# Voice bonus — model and telephony research

The brief's bonus is an outbound call for customers who do not reply. A real PSTN call requires three distinct pieces: telephony/origination, speech recognition (ASR), and text-to-speech (TTS). The existing chat orchestrator and policy engine should remain the source of truth; a voice channel only transports audio and feeds recognized customer turns into the same workflow.

## TTS candidates

### Maya 2 Native — primary model to benchmark

- GitHub: https://github.com/MayaResearch/maya2-native
- Model: https://huggingface.co/maya-research/maya2-native
- Open-weight streaming TTS for Hindi, Tamil and other Indic languages plus English; 20 built-in voices; Apache-2.0 is stated for the inference repository and the model card shows Apache-2.0 for the checkpoint.
- Important constraint: reference inference targets Linux, Python 3.10–3.12 and NVIDIA CUDA 12.8. The model card reports about 9.2 GB peak during single-seat loading plus CUDA context; a 12 GB+ NVIDIA GPU is recommended. This is not suitable for a free edge-worker runtime.
- It is TTS only, not speech recognition or the conversational agent. Accent/voice quality and names, addresses, PIN pronunciation and code-mixed speech must be tested on actual prompts.

### VEXYL-TTS / Indic Parler-TTS — integration wrapper to inspect

- GitHub: https://github.com/vexyl-ai/vexyl-tts
- Model: https://huggingface.co/ai4bharat/indic-parler-tts
- The wrapper exposes REST and WebSocket synthesis, voice styles and many Indic languages. Its repository is Apache-2.0; the underlying Indic Parler-TTS model card also identifies Apache-2.0 and lists Hindi/Tamil support.
- The repository reports approximately 3–4 GB GPU VRAM or 4–6 GB CPU RAM and includes GPU/MPS paths. These are repository-reported figures; benchmark on the target machine rather than assuming real-time telephony performance.
- It is a small community wrapper, so inspect its code, supply chain, dependency pins, model license and audio behavior before adopting it.

### Indic-Speak — alternative model to evaluate

- Model: https://huggingface.co/bodhan-ai/indic-speak
- The model card describes 22 Indian languages and a license permitting commercial use subject to attribution, share-alike and high usage/revenue thresholds. It does not support voice cloning. It may be a useful quality benchmark, but the model and license should be reviewed before product integration.

## ASR

Maya 2 Native is not ASR. For a voice call, test an Indic speech-recognition model separately (for example AI4Bharat IndicConformer or a current Indic-Transcribe release) using Tamil, Hindi and Hinglish calls. Evaluate word error and, more importantly, exact extraction of AWB-like digits, six-digit PINs, house numbers, dates and delivery-slot intent. Verify the current model license before deployment.

## Telephony

Exotel AgentStream has a documented Connect Voice AI API: an outbound call can be connected to a public bidirectional WebSocket endpoint, and the bot owns ASR, LLM and TTS. Documentation specifies 16-bit mono PCM at 8 kHz by default, with 16/24 kHz options. The India endpoint is `api.in.exotel.com`; the call requires Exotel account credentials and an ExoPhone/CallerId. See:

- https://developer.exotel.com/docs/agentstream/connect-voice-ai
- https://developer.exotel.com/docs/getting-started/quickstart-voice-bot

Do not promise a live voice bonus until provider credentials, account/KYC, caller ID, public WSS hosting and a real test call are available. Keep the provider replaceable. If telephony cannot be enabled in the competition environment, deliver a clearly labelled voice simulation rather than claiming a real outbound call.

## Recommended order

1. Complete and deploy the core chat workflow first.
2. Add a `VoiceProvider` interface and voice-call eligibility state.
3. Implement an Exotel adapter if credentials and compliance are available.
4. Host ASR/TTS on GPU-backed infrastructure separate from the edge API; test Hindi/Tamil script outputs, number normalization, interruption and latency.
5. Call only after the configured one-reminder policy, and never after STOP, human takeover or a closed/refused case.
