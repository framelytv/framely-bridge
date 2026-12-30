// Framely's VST 3 host: a small program that holds one plugin for one job, and then ends.
//
//   framely-vst-host list     <module>
//   framely-vst-host describe <module> <class> [--state <file>] [--params <file>]
//   framely-vst-host render   <module> <class> --in <wav> --out <wav> [--state <file>] [--params <file>]
//                             [--at <sample>] [--bpm <tempo>] [--tail <samples>]
//   framely-vst-host window   <module> <class> --keep <file> [--state <file>] [--params <file>] [--title <words>]
//
// Framely Bridge starts it, always with a plugin it found itself in this computer's own plugin folders. A plugin is
// somebody else's code: whatever it does wrong (stops answering, crashes, eats memory) it does in here, and Bridge
// carries on. Answers are one JSON object on standard output; while rendering, lines of "progress 0.42" come first,
// and while a window is open, "changed" each time what the plugin holds has been written to the --keep file.
//
// The state file is Framely's own small wrapper round the two states a VST 3 plugin has:
//   "FRVS" 1, length, the processor's state, length, the controller's state (lengths 32-bit, little-endian).

#include "pluginterfaces/base/funknownimpl.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/vsttypes.h"
#include "public.sdk/source/common/memorystream.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "public.sdk/source/vst/hosting/processdata.h"
#include "public.sdk/source/vst/utility/stringconvert.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <map>
#include <string>
#include <thread>
#include <vector>

#include <objbase.h>
#include <ole2.h>
#include <windows.h>

using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {

// What went wrong, as Bridge reads it.
enum Exit { kOk = 0, kUsage = 2, kNotLoaded = 3, kNotSuitable = 4, kFile = 5, kNoWindow = 6, kCrashed = 9 };

constexpr int32 kBlock = 1024;
constexpr size_t kMaxState = 32u << 20;
constexpr int kMaxParams = 512;

[[noreturn]] void fail (Exit code, const std::string& why)
{
	std::fprintf (stderr, "%s\n", why.c_str ());
	std::fflush (stderr);
	std::fflush (stdout);
	// Not exit(): a plugin's own clean-up may be what is broken.
	TerminateProcess (GetCurrentProcess (), code);
	std::abort ();
}

LONG WINAPI crashed (EXCEPTION_POINTERS* info)
{
	std::fprintf (stderr, "The plugin crashed (0x%08lX).\n", info->ExceptionRecord->ExceptionCode);
	std::fflush (stderr);
	TerminateProcess (GetCurrentProcess (), kCrashed);
	return EXCEPTION_EXECUTE_HANDLER;
}

//--- Words ----------------------------------------------------------------------------------------------------------

std::string narrow (const wchar_t* text)
{
	int size = WideCharToMultiByte (CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
	std::string out (size > 0 ? size - 1 : 0, '\0');
	if (size > 1)
		WideCharToMultiByte (CP_UTF8, 0, text, -1, out.data (), size, nullptr, nullptr);
	return out;
}

std::wstring widen (const std::string& text)
{
	int size = MultiByteToWideChar (CP_UTF8, 0, text.c_str (), -1, nullptr, 0);
	std::wstring out (size > 0 ? size - 1 : 0, L'\0');
	if (size > 1)
		MultiByteToWideChar (CP_UTF8, 0, text.c_str (), -1, out.data (), size);
	return out;
}

std::string words (const String128& text)
{
	wchar_t copy[129] {};
	for (int i = 0; i < 128 && text[i]; ++i)
		copy[i] = static_cast<wchar_t> (text[i]);
	return narrow (copy);
}

std::string json (const std::string& text)
{
	std::string out = "\"";
	for (unsigned char c : text)
	{
		if (c == '"' || c == '\\')
			(out += '\\') += static_cast<char> (c);
		else if (c < 0x20 || c == 0x7f)
			out += ' ';
		else
			out += static_cast<char> (c);
	}
	return out + "\"";
}

std::string json (double value)
{
	if (!std::isfinite (value))
		value = 0;
	char out[40];
	std::snprintf (out, sizeof out, "%.9g", value);
	return out;
}

//--- Files ----------------------------------------------------------------------------------------------------------

std::vector<char> readAll (const std::wstring& path, size_t limit)
{
	FILE* file = nullptr;
	if (_wfopen_s (&file, path.c_str (), L"rb") != 0 || !file)
		fail (kFile, "A file for the plugin could not be read.");
	std::vector<char> out;
	char buffer[65536];
	for (size_t got; (got = std::fread (buffer, 1, sizeof buffer, file)) > 0;)
	{
		out.insert (out.end (), buffer, buffer + got);
		if (out.size () > limit)
			fail (kFile, "A file for the plugin is larger than it may be.");
	}
	std::fclose (file);
	return out;
}

/** Written beside and then moved into place, so that a reader never finds half of it. */
bool writeAll (const std::wstring& path, const std::vector<char>& data)
{
	const std::wstring part = path + L".part";
	FILE* file = nullptr;
	if (_wfopen_s (&file, part.c_str (), L"wb") != 0 || !file)
		return false;
	const bool ok = data.empty () || std::fwrite (data.data (), 1, data.size (), file) == data.size ();
	return std::fclose (file) == 0 && ok && MoveFileExW (part.c_str (), path.c_str (), MOVEFILE_REPLACE_EXISTING);
}

/** 32-bit float WAV, two channels: the only kind that comes and goes here. */
struct WavIn
{
	FILE* file = nullptr;
	uint32 rate = 0;
	int64 frames = 0;
	void open (const std::wstring& path)
	{
		if (_wfopen_s (&file, path.c_str (), L"rb") != 0 || !file)
			fail (kFile, "The sound could not be read.");
		char id[4];
		uint32 size = 0;
		char riff[12];
		if (std::fread (riff, 1, 12, file) != 12 || std::memcmp (riff, "RIFF", 4) || std::memcmp (riff + 8, "WAVE", 4))
			fail (kFile, "The sound is not a WAV.");
		bool format = false;
		while (std::fread (id, 1, 4, file) == 4 && std::fread (&size, 1, 4, file) == 4)
		{
			if (!std::memcmp (id, "fmt ", 4) && size >= 16 && size <= 64)
			{
				unsigned char fmt[64];
				if (std::fread (fmt, 1, size, file) != size)
					break;
				uint16 tag, channels, bits;
				std::memcpy (&tag, fmt, 2);
				std::memcpy (&channels, fmt + 2, 2);
				std::memcpy (&rate, fmt + 4, 4);
				std::memcpy (&bits, fmt + 14, 2);
				format = tag == 3 && channels == 2 && bits == 32 && rate >= 8000 && rate <= 192000;
				if (size & 1)
					std::fseek (file, 1, SEEK_CUR);
			}
			else if (!std::memcmp (id, "data", 4))
			{
				if (!format)
					break;
				frames = size / 8;
				return;
			}
			else
				_fseeki64 (file, static_cast<int64> (size) + (size & 1), SEEK_CUR);
		}
		fail (kFile, "The sound is not 32-bit stereo.");
	}
	/** Fills both channels; silence once it has run out. */
	void read (float* left, float* right, int32 count)
	{
		static float mixed[kBlock * 2];
		const size_t got = std::fread (mixed, 8, count, file);
		for (int32 i = 0; i < count; ++i)
		{
			left[i] = i < static_cast<int32> (got) ? mixed[i * 2] : 0.f;
			right[i] = i < static_cast<int32> (got) ? mixed[i * 2 + 1] : 0.f;
		}
	}
};

struct WavOut
{
	FILE* file = nullptr;
	uint32 rate = 0;
	int64 frames = 0;
	bool ok = true;
	void open (const std::wstring& path, uint32 sampleRate)
	{
		rate = sampleRate;
		if (_wfopen_s (&file, path.c_str (), L"wb+") != 0 || !file)
			fail (kFile, "The sound could not be written.");
		header (0);
	}
	void header (int64 count)
	{
		unsigned char head[44];
		const uint32 bytes = static_cast<uint32> (count * 8), riff = 36 + bytes, fmt = 16, perSecond = rate * 8;
		const uint16 tag = 3, channels = 2, align = 8, bits = 32;
		std::memcpy (head, "RIFF", 4);
		std::memcpy (head + 4, &riff, 4);
		std::memcpy (head + 8, "WAVEfmt ", 8);
		std::memcpy (head + 16, &fmt, 4);
		std::memcpy (head + 20, &tag, 2);
		std::memcpy (head + 22, &channels, 2);
		std::memcpy (head + 24, &rate, 4);
		std::memcpy (head + 28, &perSecond, 4);
		std::memcpy (head + 32, &align, 2);
		std::memcpy (head + 34, &bits, 2);
		std::memcpy (head + 36, "data", 4);
		std::memcpy (head + 40, &bytes, 4);
		std::fseek (file, 0, SEEK_SET);
		ok = ok && std::fwrite (head, 1, 44, file) == 44;
	}
	void write (const float* left, const float* right, int32 count)
	{
		static float mixed[kBlock * 2];
		for (int32 i = 0; i < count; ++i)
		{
			mixed[i * 2] = left[i];
			mixed[i * 2 + 1] = right[i];
		}
		ok = ok && std::fwrite (mixed, 8, count, file) == static_cast<size_t> (count);
		frames += count;
	}
	void close (int64 keep)
	{
		header (keep);
		std::fflush (file);
		ok = ok && _chsize_s (_fileno (file), 44 + keep * 8) == 0;
		ok = std::fclose (file) == 0 && ok;
		if (!ok)
			fail (kFile, "The sound could not be written (is the disk full?).");
	}
};

//--- The host, as a plugin sees it ----------------------------------------------------------------------------------

class Host final : public U::ImplementsNonDestroyable<U::Directly<IComponentHandler, IHostApplication>>
{
public:
	std::map<ParamID, ParamValue> pending;
	bool edited = false;
	bool restarted = false;

	tresult PLUGIN_API beginEdit (ParamID) override { return kResultOk; }
	tresult PLUGIN_API performEdit (ParamID id, ParamValue value) override
	{
		pending[id] = value;
		edited = true;
		return kResultOk;
	}
	tresult PLUGIN_API endEdit (ParamID) override { return kResultOk; }
	tresult PLUGIN_API restartComponent (int32) override
	{
		restarted = edited = true;
		return kResultOk;
	}
	tresult PLUGIN_API getName (String128 name) override
	{
		const char* text = "Framely";
		int i = 0;
		for (; text[i]; ++i)
			name[i] = text[i];
		name[i] = 0;
		return kResultOk;
	}
	tresult PLUGIN_API createInstance (TUID cid, TUID iid, void** obj) override { return classes.createInstance (cid, iid, obj); }

private:
	HostApplication classes;
};

Host gHost;

//--- One plugin -----------------------------------------------------------------------------------------------------

struct Plugin
{
	VST3::Hosting::Module::Ptr module;
	VST3::Hosting::ClassInfo info;
	IPtr<PlugProvider> provider;
	IPtr<IComponent> component;
	IPtr<IEditController> controller;
	IPtr<IAudioProcessor> processor;
	HostProcessData data;
	ParameterChanges changes, outChanges;
	ProcessContext context {};
	int32 inChannels = 0, outChannels = 0;
	bool running = false;

	void load (const std::string& path)
	{
		std::string why;
		module = VST3::Hosting::Module::create (path, why);
		if (!module)
			fail (kNotLoaded, "The plugin would not open.");
	}

	void create (const std::string& uid)
	{
		const auto factory = module->getFactory ();
		factory.setHostContext (static_cast<IHostApplication*> (&gHost));
		bool found = false;
		for (const auto& one : factory.classInfos ())
			if (one.category () == kVstAudioEffectClass && one.ID ().toString () == uid)
			{
				info = one;
				found = true;
			}
		if (!found)
			fail (kNotLoaded, "The plugin is no longer in that file.");
		PluginContextFactory::instance ().setPluginContext (static_cast<IHostApplication*> (&gHost));
		provider = owned (new PlugProvider (factory, info, true));
		if (!provider->initialize ())
			fail (kNotLoaded, "The plugin would not start.");
		component = owned (provider->getComponent ());
		controller = owned (provider->getController ());
		processor = U::cast<IAudioProcessor> (component);
		if (!component || !processor)
			fail (kNotLoaded, "The plugin would not start.");
		if (controller)
			controller->setComponentHandler (&gHost);
	}

	void restore (const std::vector<char>& saved)
	{
		if (saved.empty ())
			return;
		auto part = [&saved] (size_t& at) {
			uint32 size = 0;
			if (at + 4 > saved.size ())
				fail (kFile, "The plugin's saved settings are damaged.");
			std::memcpy (&size, saved.data () + at, 4);
			at += 4;
			if (size > saved.size () - at)
				fail (kFile, "The plugin's saved settings are damaged.");
			std::vector<char> out (saved.begin () + at, saved.begin () + at + size);
			at += size;
			return out;
		};
		if (saved.size () < 13 || std::memcmp (saved.data (), "FRVS\1", 5))
			fail (kFile, "The plugin's saved settings are damaged.");
		size_t at = 5;
		auto forComponent = part (at), forController = part (at);
		if (!forComponent.empty ())
		{
			MemoryStream stream (forComponent.data (), forComponent.size ());
			component->setState (&stream);
			if (controller)
			{
				stream.seek (0, IBStream::kIBSeekSet, nullptr);
				controller->setComponentState (&stream);
			}
		}
		if (controller && !forController.empty ())
		{
			MemoryStream stream (forController.data (), forController.size ());
			controller->setState (&stream);
		}
	}

	std::vector<char> save ()
	{
		MemoryStream forComponent, forController;
		component->getState (&forComponent);
		if (controller)
			controller->getState (&forController);
		std::vector<char> out {'F', 'R', 'V', 'S', 1};
		for (MemoryStream* stream : {&forComponent, &forController})
		{
			const auto size = static_cast<uint32> (stream->getSize ());
			const char* bytes = reinterpret_cast<const char*> (&size);
			out.insert (out.end (), bytes, bytes + 4);
			if (size)
				out.insert (out.end (), stream->getData (), stream->getData () + size);
		}
		return out;
	}

	/** Settings changed since the state was kept: "<id> <0 to 1>" a line. Told to both halves; the processor hears at its next block. */
	void change (const std::vector<char>& lines)
	{
		std::string text (lines.begin (), lines.end ());
		size_t at = 0;
		while (at < text.size ())
		{
			size_t end = text.find ('\n', at);
			if (end == std::string::npos)
				end = text.size ();
			unsigned long id = 0;
			double value = 0;
			if (std::sscanf (text.substr (at, end - at).c_str (), "%lu %lf", &id, &value) == 2 && value >= 0 && value <= 1)
			{
				if (controller)
					controller->setParamNormalized (static_cast<ParamID> (id), value);
				gHost.pending[static_cast<ParamID> (id)] = value;
			}
			at = end + 1;
		}
	}

	/** Ready to take sound: two channels if it can, one if not. */
	void start (double rate, int32 mode)
	{
		if (processor->canProcessSampleSize (kSample32) != kResultTrue)
			fail (kNotSuitable, "The plugin does not take 32-bit sound.");
		const int32 ins = component->getBusCount (kAudio, kInput), outs = component->getBusCount (kAudio, kOutput);
		if (ins < 1 || outs < 1)
			fail (kNotSuitable, "The plugin takes no sound in, so it is not an effect.");
		// Everything past the first in and out (side chains, extra outputs) is asked for as it is, and left off.
		auto arrange = [&] (SpeakerArrangement first) {
			std::vector<SpeakerArrangement> in (ins), out (outs);
			for (int32 i = 0; i < ins; ++i)
				processor->getBusArrangement (kInput, i, in[i]);
			for (int32 i = 0; i < outs; ++i)
				processor->getBusArrangement (kOutput, i, out[i]);
			in[0] = out[0] = first;
			return processor->setBusArrangements (in.data (), ins, out.data (), outs) == kResultTrue;
		};
		if (!arrange (SpeakerArr::kStereo))
			arrange (SpeakerArr::kMono);
		auto channels = [&] (BusDirection direction) {
			BusInfo bus {};
			component->getBusInfo (kAudio, direction, 0, bus);
			return bus.channelCount;
		};
		inChannels = channels (kInput);
		outChannels = channels (kOutput);
		if (inChannels < 1 || outChannels < 1 || inChannels > 64 || outChannels > 64)
			fail (kNotSuitable, "The plugin takes a kind of sound Framely doesn't make.");
		ProcessSetup setup {mode, kSample32, kBlock, rate};
		if (processor->setupProcessing (setup) == kResultFalse)
			fail (kNotSuitable, "The plugin would not be set up for this sound.");
		for (int32 i = 0; i < ins; ++i)
			component->activateBus (kAudio, kInput, i, i == 0);
		for (int32 i = 0; i < outs; ++i)
			component->activateBus (kAudio, kOutput, i, i == 0);
		if (!data.prepare (*component, kBlock, kSample32))
			fail (kNotSuitable, "The plugin could not be given room for the sound.");
		context.state = ProcessContext::kPlaying | ProcessContext::kTempoValid | ProcessContext::kTimeSigValid |
		                ProcessContext::kProjectTimeMusicValid | ProcessContext::kContTimeValid;
		context.sampleRate = rate;
		context.tempo = 120;
		context.timeSigNumerator = context.timeSigDenominator = 4;
		data.processMode = mode;
		data.processContext = &context;
		data.inputParameterChanges = &changes;
		data.outputParameterChanges = &outChanges;
		if (component->setActive (true) == kResultFalse)
			fail (kNotLoaded, "The plugin would not start.");
		processor->setProcessing (true);
		running = true;
	}

	void run (const float* left, const float* right, float* outLeft, float* outRight, int32 count, int64 at)
	{
		changes.clearQueue ();
		outChanges.clearQueue ();
		for (const auto& [id, value] : gHost.pending)
		{
			int32 index = 0;
			if (auto* queue = changes.addParameterData (id, index))
				queue->addPoint (0, value, index);
		}
		gHost.pending.clear ();
		for (int32 bus = 0; bus < data.numInputs; ++bus)
			for (int32 c = 0; c < data.inputs[bus].numChannels; ++c)
			{
				float* to = data.inputs[bus].channelBuffers32[c];
				if (bus > 0 || c > 1 || !left)
					std::memset (to, 0, sizeof (float) * count);
				else if (inChannels == 1)
					for (int32 i = 0; i < count; ++i)
						to[i] = (left[i] + right[i]) * 0.5f;
				else
					std::memcpy (to, c == 0 ? left : right, sizeof (float) * count);
			}
		for (int32 bus = 0; bus < data.numInputs; ++bus)
			data.inputs[bus].silenceFlags = left && bus == 0 ? 0 : HostProcessData::kAllChannelsSilent;
		for (int32 bus = 0; bus < data.numOutputs; ++bus)
		{
			data.outputs[bus].silenceFlags = 0;
			for (int32 c = 0; c < data.outputs[bus].numChannels; ++c)
				std::memset (data.outputs[bus].channelBuffers32[c], 0, sizeof (float) * count);
		}
		data.numSamples = count;
		context.projectTimeSamples = context.continousTimeSamples = at;
		context.projectTimeMusic = static_cast<double> (at) / context.sampleRate * context.tempo / 60.0;
		context.barPositionMusic = std::floor (context.projectTimeMusic / 4) * 4;
		context.state |= ProcessContext::kBarPositionValid;
		if (processor->process (data) != kResultOk && outLeft)
			fail (kNotSuitable, "The plugin would not work on this sound.");
		if (outLeft)
		{
			std::memcpy (outLeft, data.outputs[0].channelBuffers32[0], sizeof (float) * count);
			std::memcpy (outRight, data.outputs[0].channelBuffers32[outChannels > 1 ? 1 : 0], sizeof (float) * count);
		}
	}

	/** A fifth of a second of silence: settings arrive, and what smooths them has settled before any sound does. */
	void settle ()
	{
		const auto blocks = static_cast<int> (context.sampleRate * 0.2 / kBlock) + 1;
		for (int i = 0; i < blocks; ++i)
			run (nullptr, nullptr, nullptr, nullptr, kBlock, 0);
	}

	void stop ()
	{
		if (!running)
			return;
		processor->setProcessing (false);
		component->setActive (false);
		running = false;
	}

	std::string text (ParamID id, ParamValue value)
	{
		String128 out {};
		return controller->getParamStringByValue (id, value, out) == kResultTrue ? words (out) : std::string ();
	}

	std::string params (bool whole)
	{
		std::string out = "[";
		const int32 count = controller ? controller->getParameterCount () : 0;
		int told = 0;
		for (int32 i = 0; i < count && told < kMaxParams; ++i)
		{
			ParameterInfo one {};
			if (controller->getParameterInfo (i, one) != kResultTrue)
				continue;
			// Hidden ones, meters and lists of presets are not settings to show.
			if (one.flags & (ParameterInfo::kIsHidden | ParameterInfo::kIsReadOnly | ParameterInfo::kIsProgramChange))
				continue;
			const ParamValue value = controller->getParamNormalized (one.id);
			if (told++)
				out += ",";
			out += "{\"id\":" + std::to_string (one.id) + ",\"value\":" + json (value) + ",\"text\":" + json (text (one.id, value));
			if (whole)
			{
				out += ",\"name\":" + json (words (one.title)) + ",\"units\":" + json (words (one.units)) + ",\"steps\":" + std::to_string (one.stepCount) + ",\"usual\":" + json (one.defaultNormalizedValue);
				out += std::string (",\"bypass\":") + (one.flags & ParameterInfo::kIsBypass ? "true" : "false");
				// How the plugin itself writes its values, sampled: the page shows the nearest while a slider moves.
				const int32 samples = one.stepCount > 0 && one.stepCount <= 64 ? one.stepCount : 40;
				out += ",\"texts\":[";
				for (int32 s = 0; s <= samples; ++s)
					out += (s ? "," : "") + json (text (one.id, static_cast<double> (s) / samples));
				out += "]";
			}
			out += "}";
		}
		return out + "]";
	}
};

//--- Its own window -------------------------------------------------------------------------------------------------

constexpr UINT kCloseAsked = WM_APP + 1;
HWND gWindow = nullptr;
IPlugView* gView = nullptr;
bool gResizing = false;

class Frame final : public U::ImplementsNonDestroyable<U::Directly<IPlugFrame>>
{
public:
	tresult PLUGIN_API resizeView (IPlugView* view, ViewRect* size) override
	{
		if (!view || !size || !gWindow)
			return kInvalidArgument;
		gResizing = true;
		RECT box {0, 0, size->getWidth (), size->getHeight ()};
		AdjustWindowRectEx (&box, static_cast<DWORD> (GetWindowLongPtrW (gWindow, GWL_STYLE)), FALSE, static_cast<DWORD> (GetWindowLongPtrW (gWindow, GWL_EXSTYLE)));
		SetWindowPos (gWindow, nullptr, 0, 0, box.right - box.left, box.bottom - box.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
		gResizing = false;
		return view->onSize (size);
	}
};

LRESULT CALLBACK windowProc (HWND window, UINT message, WPARAM w, LPARAM l)
{
	switch (message)
	{
		case WM_SIZE:
			if (gView && !gResizing && w != SIZE_MINIMIZED)
			{
				ViewRect size (0, 0, LOWORD (l), HIWORD (l));
				if (gView->canResize () == kResultTrue)
				{
					gView->checkSizeConstraint (&size);
					gView->onSize (&size);
				}
			}
			return 0;
		case WM_CLOSE:
		case kCloseAsked:
			DestroyWindow (window);
			return 0;
		case WM_DESTROY:
			PostQuitMessage (0);
			return 0;
		default:
			return DefWindowProcW (window, message, w, l);
	}
}

int openWindow (Plugin& plugin, const std::wstring& keep, const std::wstring& title)
{
	if (!plugin.controller)
		fail (kNoWindow, "This plugin has no window of its own.");
	IPtr<IPlugView> view = owned (plugin.controller->createView (ViewType::kEditor));
	if (!view || view->isPlatformTypeSupported (kPlatformTypeHWND) != kResultTrue)
		fail (kNoWindow, "This plugin has no window of its own.");

	WNDCLASSEXW kind {sizeof kind};
	kind.lpfnWndProc = windowProc;
	kind.hInstance = GetModuleHandleW (nullptr);
	kind.hCursor = LoadCursorW (nullptr, IDC_ARROW);
	kind.hbrBackground = static_cast<HBRUSH> (GetStockObject (BLACK_BRUSH));
	kind.lpszClassName = L"FramelyPluginWindow";
	RegisterClassExW (&kind);
	DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;
	if (view->canResize () == kResultTrue)
		style |= WS_THICKFRAME | WS_MAXIMIZEBOX;
	gWindow = CreateWindowExW (WS_EX_APPWINDOW, kind.lpszClassName, title.c_str (), style, CW_USEDEFAULT, CW_USEDEFAULT, 640, 400, nullptr, nullptr, kind.hInstance, nullptr);
	if (!gWindow)
		fail (kNoWindow, "The plugin's window could not be opened.");
	if (auto scale = U::cast<IPlugViewContentScaleSupport> (view))
		scale->setContentScaleFactor (static_cast<float> (GetDpiForWindow (gWindow)) / USER_DEFAULT_SCREEN_DPI);
	Frame frame;
	view->setFrame (&frame);
	ViewRect size {};
	if (view->getSize (&size) == kResultTrue && size.getWidth () > 0 && size.getHeight () > 0)
	{
		RECT box {0, 0, size.getWidth (), size.getHeight ()};
		AdjustWindowRectEx (&box, style, FALSE, WS_EX_APPWINDOW);
		SetWindowPos (gWindow, nullptr, 0, 0, box.right - box.left, box.bottom - box.top, SWP_NOMOVE | SWP_NOZORDER);
	}
	if (view->attached (gWindow, kPlatformTypeHWND) != kResultTrue)
		fail (kNoWindow, "The plugin's window could not be opened.");
	gView = view;
	// Brought to the front once, then an ordinary window like any other.
	ShowWindow (gWindow, SW_SHOWNORMAL);
	SetWindowPos (gWindow, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
	SetWindowPos (gWindow, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
	SetForegroundWindow (gWindow);
	std::printf ("open\n");
	std::fflush (stdout);

	// Bridge says "close" when the page asks; and when Bridge itself goes, its end of the pipe does, and so does this.
	const HWND window = gWindow;
	std::thread ([window] {
		char line[64];
		while (std::fgets (line, sizeof line, stdin))
			if (!std::strncmp (line, "close", 5))
				break;
		PostMessageW (window, kCloseAsked, 0, 0);
	}).detach ();

	// The processor only hears of a changed setting when it runs, and what is kept is mostly the processor's: so it is run,
	// on silence, a few times a second, and what it then holds is written down.
	SetTimer (gWindow, 1, 60, nullptr);
	ULONGLONG since = 0;
	bool owed = false;
	MSG message;
	while (GetMessageW (&message, nullptr, 0, 0) > 0)
	{
		if (message.message == WM_TIMER && message.hwnd == gWindow && message.wParam == 1)
		{
			const bool changed = gHost.edited;
			gHost.edited = false;
			plugin.run (nullptr, nullptr, nullptr, nullptr, 256, 0);
			if (changed)
			{
				owed = true;
				since = GetTickCount64 ();
			}
			// Once a hand has rested for a moment, not at every step of a drag.
			else if (owed && GetTickCount64 () - since > 350)
			{
				owed = false;
				if (writeAll (keep, plugin.save ()))
				{
					std::printf ("changed\n");
					std::fflush (stdout);
				}
			}
			continue;
		}
		TranslateMessage (&message);
		DispatchMessageW (&message);
	}
	gView = nullptr;
	view->setFrame (nullptr);
	view->removed ();
	plugin.run (nullptr, nullptr, nullptr, nullptr, 256, 0);
	if (!writeAll (keep, plugin.save ()))
		fail (kFile, "What the plugin holds could not be kept.");
	std::printf ("{\"closed\":true,\"params\":%s}\n", plugin.params (false).c_str ());
	return kOk;
}

//--- The jobs -------------------------------------------------------------------------------------------------------

int listClasses (Plugin& plugin)
{
	const auto factory = plugin.module->getFactory ();
	std::string out = "[";
	bool first = true;
	for (const auto& one : factory.classInfos ())
	{
		if (one.category () != kVstAudioEffectClass)
			continue;
		const auto kinds = one.subCategories ();
		const bool instrument = std::find (kinds.begin (), kinds.end (), "Instrument") != kinds.end ();
		std::string vendor = one.vendor ().empty () ? factory.info ().vendor () : one.vendor ();
		out += std::string (first ? "" : ",") + "{\"uid\":" + json (one.ID ().toString ()) + ",\"name\":" + json (one.name ()) + ",\"vendor\":" + json (vendor) + ",\"version\":" + json (one.version ()) + ",\"kinds\":" + json (one.subCategoriesString ()) + ",\"instrument\":" + (instrument ? "true" : "false") + "}";
		first = false;
	}
	std::printf ("%s]\n", out.c_str ());
	return kOk;
}

int describe (Plugin& plugin)
{
	plugin.start (48000, kOffline);
	plugin.settle ();
	bool window = false;
	if (plugin.controller)
	{
		IPtr<IPlugView> view = owned (plugin.controller->createView (ViewType::kEditor));
		window = view && view->isPlatformTypeSupported (kPlatformTypeHWND) == kResultTrue;
	}
	const uint32 tail = plugin.processor->getTailSamples ();
	std::printf ("{\"name\":%s,\"window\":%s,\"latency\":%u,\"tail\":%s,\"channels\":[%d,%d],\"params\":%s}\n", json (plugin.info.name ()).c_str (), window ? "true" : "false", plugin.processor->getLatencySamples (),
	             tail == kInfiniteTail ? "-1" : std::to_string (tail).c_str (), plugin.inChannels, plugin.outChannels, plugin.params (true).c_str ());
	plugin.stop ();
	return kOk;
}

int render (Plugin& plugin, const std::wstring& from, const std::wstring& to, int64 at, double bpm, int64 tailLimit)
{
	WavIn in;
	in.open (from);
	plugin.start (in.rate, kOffline);
	plugin.context.tempo = bpm;
	plugin.settle ();
	const int64 latency = std::min<int64> (plugin.processor->getLatencySamples (), in.rate * 10ll);
	const uint32 told = plugin.processor->getTailSamples ();
	const int64 tail = told == kInfiniteTail ? tailLimit : std::min<int64> (told, tailLimit);
	const int64 total = in.frames + tail, all = total + latency;
	WavOut out;
	out.open (to, in.rate);
	std::vector<float> l (kBlock), r (kBlock), ol (kBlock), or_ (kBlock);
	int64 mended = 0, loud = 0, skip = latency;
	int lastTold = -1;
	for (int64 done = 0; done < all;)
	{
		const auto count = static_cast<int32> (std::min<int64> (kBlock, all - done));
		in.read (l.data (), r.data (), count);
		plugin.run (l.data (), r.data (), ol.data (), or_.data (), count, at + done);
		for (int32 i = 0; i < count; ++i)
			for (float* one : {&ol[i], &or_[i]})
			{
				if (!std::isfinite (*one))
				{
					*one = 0;
					++mended;
				}
				// 24 dB over full scale is a fault, not a sound.
				*one = std::clamp (*one, -16.f, 16.f);
			}
		// What it held back at the start (its latency) comes off the front, so that the sound stays in time.
		const auto drop = static_cast<int32> (std::min<int64> (skip, count));
		skip -= drop;
		for (int32 i = drop; i < count; ++i)
			if (std::fabs (ol[i]) > 1e-5f || std::fabs (or_[i]) > 1e-5f)
				loud = out.frames + (i - drop) + 1;
		if (count > drop)
			out.write (ol.data () + drop, or_.data () + drop, count - drop);
		done += count;
		const int now = static_cast<int> (done * 100 / all);
		if (now != lastTold)
		{
			lastTold = now;
			std::printf ("progress %.2f\n", now / 100.0);
			std::fflush (stdout);
		}
	}
	// A tail is kept as far as it can be heard, never shorter than what went in.
	const int64 keep = std::min (out.frames, std::max (in.frames, loud));
	out.close (keep);
	std::printf ("{\"frames\":%lld,\"rate\":%u,\"latency\":%lld,\"mended\":%lld}\n", static_cast<long long> (keep), in.rate, static_cast<long long> (latency), static_cast<long long> (mended));
	plugin.stop ();
	return kOk;
}

} // namespace

int wmain (int argc, wchar_t** argv)
{
	SetErrorMode (SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
	SetUnhandledExceptionFilter (crashed);
	// A limit on what one plugin may take, and nothing it starts outlives it.
	if (HANDLE limits = CreateJobObjectW (nullptr, nullptr))
	{
		JOBOBJECT_EXTENDED_LIMIT_INFORMATION rules {};
		rules.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
		rules.ProcessMemoryLimit = SIZE_T {6} << 30;
		SetInformationJobObject (limits, JobObjectExtendedLimitInformation, &rules, sizeof rules);
		AssignProcessToJobObject (limits, GetCurrentProcess ());
	}
	// Never a library from the folder this happens to run in.
	SetDllDirectoryW (L"");
	SetProcessDpiAwarenessContext (DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
	_setmode (_fileno (stdout), _O_BINARY);
	_setmode (_fileno (stderr), _O_BINARY);
	OleInitialize (nullptr);

	if (argc < 3)
		fail (kUsage, "list|describe|render|window <module> ...");
	const std::wstring job = argv[1];
	const bool list = job == L"list";
	if (!list && argc < 4)
		fail (kUsage, "Which plugin in that file?");
	std::map<std::wstring, std::wstring> options;
	for (int i = list ? 3 : 4; i + 1 < argc; i += 2)
		options[argv[i]] = argv[i + 1];
	auto number = [&options] (const wchar_t* name, double usual) {
		const auto found = options.find (name);
		return found == options.end () ? usual : _wtof (found->second.c_str ());
	};

	// Left to the system when the process ends: many plugins are only ever closed by their host closing, and a fault while
	// tidying up would turn finished work into a failure.
	auto* plugin = new Plugin;
	plugin->load (narrow (argv[2]));
	int code = kUsage;
	if (list)
		code = listClasses (*plugin);
	else
	{
		plugin->create (narrow (argv[3]));
		if (options.count (L"--state"))
			plugin->restore (readAll (options[L"--state"], kMaxState));
		if (options.count (L"--params"))
			plugin->change (readAll (options[L"--params"], 1u << 20));
		if (job == L"describe")
			code = describe (*plugin);
		else if (job == L"render" && options.count (L"--in") && options.count (L"--out"))
			code = render (*plugin, options[L"--in"], options[L"--out"], static_cast<int64> (number (L"--at", 0)), std::clamp (number (L"--bpm", 120), 20.0, 400.0), static_cast<int64> (std::clamp (number (L"--tail", 0), 0.0, 192000.0 * 60)));
		else if (job == L"window" && options.count (L"--keep"))
		{
			plugin->start (48000, kRealtime);
			plugin->settle ();
			gHost.edited = false;
			code = openWindow (*plugin, options[L"--keep"], options.count (L"--title") ? options[L"--title"] : widen (plugin->info.name ()));
		}
		else
			fail (kUsage, "Not something this program does.");
	}
	std::fflush (stdout);
	TerminateProcess (GetCurrentProcess (), code);
	return code;
}
