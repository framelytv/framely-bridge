// A VST 3 file for Framely's own tests. It is never shipped: it is built when the tests are, and thrown away.
//
//   Framely Test Gain    an effect: Level (0 to 2), Flip (off, on), a quarter-second echo as its tail, 64 samples of
//                        latency (which the host has to take off again), and a small window with a slider.
//   Framely Test Crash   an effect that crashes when it is given sound.
//   Framely Test Stuck   an effect that never comes back once it is given sound.
//   Framely Test Synth   an instrument, which Framely must not offer.

// First: it renames what the others would declare.
#include "public.sdk/source/vst/vstsinglecomponenteffect.h"

#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/base/ustring.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "public.sdk/source/common/pluginview.h"
#include "public.sdk/source/main/pluginfactory.h"
#include "public.sdk/source/vst/vstparameters.h"

#include <windows.h>
#include <commctrl.h>
#include <cstdlib>
#include <vector>

using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {
enum : ParamID { kLevel = 1, kFlip = 2 };
constexpr int32 kLatency = 64;

class Effect;
class View final : public CPluginView
{
public:
	explicit View (Effect* owner);
	tresult PLUGIN_API isPlatformTypeSupported (FIDString type) override { return FIDStringsEqual (type, kPlatformTypeHWND) ? kResultTrue : kResultFalse; }
	void attachedToParent () override;
	void removedFromParent () override;
	void moved ();
	Effect* effect;
	HWND panel = nullptr, slider = nullptr;
};

class Effect : public SingleComponentEffect
{
public:
	static FUnknown* make (void*) { return static_cast<IAudioProcessor*> (new Effect); }

	tresult PLUGIN_API initialize (FUnknown* context) override
	{
		const tresult result = SingleComponentEffect::initialize (context);
		if (result != kResultOk)
			return result;
		addAudioInput (STR16 ("In"), SpeakerArr::kStereo);
		addAudioOutput (STR16 ("Out"), SpeakerArr::kStereo);
		parameters.addParameter (new RangeParameter (STR16 ("Level"), kLevel, STR16 ("x"), 0, 2, 1));
		auto* flip = new StringListParameter (STR16 ("Flip"), kFlip);
		flip->appendString (STR16 ("Off"));
		flip->appendString (STR16 ("On"));
		parameters.addParameter (flip);
		return kResultOk;
	}
	tresult PLUGIN_API setBusArrangements (SpeakerArrangement* in, int32 ins, SpeakerArrangement* out, int32 outs) override
	{
		return ins == 1 && outs == 1 && in[0] == SpeakerArr::kStereo && out[0] == SpeakerArr::kStereo ? kResultTrue : kResultFalse;
	}
	tresult PLUGIN_API setupProcessing (ProcessSetup& setup) override
	{
		echo = static_cast<int32> (setup.sampleRate / 4);
		held.assign (static_cast<size_t> (echo + kLatency + 1) * 2, 0.f);
		at = 0;
		return SingleComponentEffect::setupProcessing (setup);
	}
	uint32 PLUGIN_API getLatencySamples () override { return kLatency; }
	uint32 PLUGIN_API getTailSamples () override { return static_cast<uint32> (echo); }
	tresult PLUGIN_API process (ProcessData& data) override
	{
		if (data.inputParameterChanges)
			for (int32 i = 0; i < data.inputParameterChanges->getParameterCount (); ++i)
				if (auto* queue = data.inputParameterChanges->getParameterData (i))
				{
					int32 offset;
					ParamValue value;
					if (queue->getPointCount () > 0 && queue->getPoint (queue->getPointCount () - 1, offset, value) == kResultTrue)
						(queue->getParameterId () == kLevel ? level : flip) = value;
				}
		const float gain = static_cast<float> (level * 2 * (flip > 0.5 ? -1 : 1));
		const size_t size = held.size () / 2;
		for (int32 i = 0; i < data.numSamples; ++i, at = (at + 1) % size)
			for (int c = 0; c < 2; ++c)
			{
				held[at * 2 + c] = data.inputs[0].channelBuffers32[c][i];
				const float now = held[(at + size - kLatency) % size * 2 + c];
				const float then = held[(at + size - kLatency - echo) % size * 2 + c];
				data.outputs[0].channelBuffers32[c][i] = gain * (now + 0.25f * then);
			}
		return kResultOk;
	}
	tresult PLUGIN_API getState (IBStream* stream) override
	{
		double both[2] {level, flip};
		return stream->write (both, sizeof both, nullptr);
	}
	tresult PLUGIN_API setState (IBStream* stream) override
	{
		double both[2] {};
		int32 got = 0;
		if (stream->read (both, sizeof both, &got) != kResultOk || got != sizeof both)
			return kResultFalse;
		setParamNormalized (kLevel, level = both[0]);
		setParamNormalized (kFlip, flip = both[1]);
		return kResultOk;
	}
	IPlugView* PLUGIN_API createView (FIDString name) override { return FIDStringsEqual (name, ViewType::kEditor) ? new View (this) : nullptr; }

	double level = 0.5, flip = 0;

private:
	std::vector<float> held;
	size_t at = 0;
	int32 echo = 0;
};

LRESULT CALLBACK panelProc (HWND window, UINT message, WPARAM w, LPARAM l)
{
	auto* view = reinterpret_cast<View*> (GetWindowLongPtrW (window, GWLP_USERDATA));
	if (view && message == WM_HSCROLL)
		view->moved ();
	// For tests that have no hand to move a slider with: the slider moves by itself, once.
	if (view && message == WM_TIMER)
	{
		KillTimer (window, 1);
		SendMessageW (view->slider, TBM_SETPOS, TRUE, 25);
		view->moved ();
	}
	return DefWindowProcW (window, message, w, l);
}

View::View (Effect* owner) : effect (owner) { rect = {0, 0, 360, 140}; }

void View::attachedToParent ()
{
	HINSTANCE self = nullptr;
	GetModuleHandleExW (GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, reinterpret_cast<LPCWSTR> (&panelProc), &self);
	WNDCLASSW kind {};
	kind.lpfnWndProc = panelProc;
	kind.hInstance = self;
	kind.hbrBackground = reinterpret_cast<HBRUSH> (COLOR_WINDOW + 1);
	kind.lpszClassName = L"FramelyTestEffect";
	RegisterClassW (&kind);
	InitCommonControls ();
	panel = CreateWindowW (kind.lpszClassName, L"", WS_CHILD | WS_VISIBLE, 0, 0, 360, 140, static_cast<HWND> (systemWindow), nullptr, self, nullptr);
	CreateWindowW (L"STATIC", L"Framely Test Gain: Level", WS_CHILD | WS_VISIBLE, 20, 20, 320, 24, panel, nullptr, self, nullptr);
	slider = CreateWindowW (TRACKBAR_CLASSW, L"", WS_CHILD | WS_VISIBLE | TBS_HORZ, 16, 56, 328, 40, panel, nullptr, self, nullptr);
	SendMessageW (slider, TBM_SETRANGE, TRUE, MAKELPARAM (0, 100));
	SendMessageW (slider, TBM_SETPOS, TRUE, static_cast<LPARAM> (effect->getParamNormalized (kLevel) * 100));
	SetWindowLongPtrW (panel, GWLP_USERDATA, reinterpret_cast<LONG_PTR> (this));
	if (std::getenv ("FRAMELY_TEST_EFFECT_MOVES"))
		SetTimer (panel, 1, 300, nullptr);
}

void View::removedFromParent ()
{
	if (panel)
		DestroyWindow (panel);
	panel = slider = nullptr;
}

void View::moved ()
{
	const double value = SendMessageW (slider, TBM_GETPOS, 0, 0) / 100.0;
	effect->beginEdit (kLevel);
	effect->setParamNormalized (kLevel, value);
	effect->performEdit (kLevel, value);
	effect->endEdit (kLevel);
}

bool heard (const ProcessData& data)
{
	for (int32 i = 0; i < data.numSamples; ++i)
		if (data.inputs[0].channelBuffers32[0][i] != 0)
			return true;
	return false;
}

class Crash final : public Effect
{
public:
	static FUnknown* make (void*) { return static_cast<IAudioProcessor*> (new Crash); }
	tresult PLUGIN_API process (ProcessData& data) override
	{
		if (heard (data))
			*reinterpret_cast<volatile int*> (8) = 1;
		return Effect::process (data);
	}
};

class Stuck final : public Effect
{
public:
	static FUnknown* make (void*) { return static_cast<IAudioProcessor*> (new Stuck); }
	tresult PLUGIN_API process (ProcessData& data) override
	{
		while (heard (data))
			Sleep (100);
		return Effect::process (data);
	}
};
} // namespace

#define FULL_VERSION "1.2.3"
BEGIN_FACTORY_DEF ("Framely Tests", "https://example.com", "mailto:nobody@example.com")
	DEF_CLASS2 (INLINE_UID (0x46524D4C, 0x54455354, 0x4741494E, 0x00000001), PClassInfo::kManyInstances, kVstAudioEffectClass, "Framely Test Gain", 0, "Fx|Dynamics", FULL_VERSION, kVstVersionString, Effect::make)
	DEF_CLASS2 (INLINE_UID (0x46524D4C, 0x54455354, 0x43524153, 0x00000002), PClassInfo::kManyInstances, kVstAudioEffectClass, "Framely Test Crash", 0, "Fx", FULL_VERSION, kVstVersionString, Crash::make)
	DEF_CLASS2 (INLINE_UID (0x46524D4C, 0x54455354, 0x53545543, 0x00000003), PClassInfo::kManyInstances, kVstAudioEffectClass, "Framely Test Stuck", 0, "Fx", FULL_VERSION, kVstVersionString, Stuck::make)
	DEF_CLASS2 (INLINE_UID (0x46524D4C, 0x54455354, 0x53594E54, 0x00000004), PClassInfo::kManyInstances, kVstAudioEffectClass, "Framely Test Synth", 0, "Instrument|Synth", FULL_VERSION, kVstVersionString, Effect::make)
END_FACTORY
