Video Chat Assistant for Windows
================================

Speak in your language. The app turns it into English text and either
types it into the box you are in, or says it with an English voice.

This folder also holds Questions & answers (start-qa.bat): the browser
extension's job for meeting apps on the desktop. See README-QA.txt.

Install
-------
1. Install Python 3.10 to 3.13 from python.org. Keep "tcl/tk and IDLE" selected.
   Python 3.14 does not work yet, but it can stay installed: the installer
   picks 3.13, 3.12, 3.11 or 3.10.
2. Run install.bat.
3. Run start.bat.
After you download a newer version, run install.bat again: it adds what
the new version needs.

To process on this computer instead of the service device, also run
install-local.bat. The models download the first time they are used:
Whisper Large V3 is 3.1 GB and Kokoro 82M is 354 MB.

Build a standalone .exe (optional, for administrators)
------------------------------------------------------
To hand users a single app they can run without installing Python, build
it on a Windows machine:
1. Run build.bat. It reuses install.bat's .venv, adds PyInstaller, and
   produces dist\VideoChatAssistant\VideoChatAssistant.exe.
2. Ship the whole dist\VideoChatAssistant folder. On the service device,
   this folder is picked up automatically: the console's "Windows"
   download then serves the built app (with config.json, the service
   address, dropped beside the .exe) instead of the Python source.
The build is for processing on the service device. On-device models
(faster-whisper, kokoro-onnx) are not bundled; to use them, run from
source with install-local.bat.

Answer length
-------------
Under "Answers", "Answer length" sets how many sentences an answer has.
It is one setting for your account, shared with the browser extension and
the web console: change it in any of them and the others follow. (The
Windows app itself translates; the setting shapes the answers the
extension and Q&A window generate.)

Connect
-------
Under "Service device", enter the URL, your name and your password, and
click Connect. The URL is filled in from the console you downloaded this
from. The app keeps a session for 7 days. It never saves your password.
The status line under it is checked every 10 seconds:
- Green: connected.
- Amber: connected, but the model this mode needs is turned off there.
- Red: the service device cannot be reached, or you need to sign in again.

Nothing happens when you speak?
-------------------------------
Watch the Microphone bar next to the hotkey. It should move when you speak.
- If it never moves, the app says "The microphone sends only silence".
  Open Windows Settings > Privacy & security > Microphone, turn on
  microphone access and "Let desktop apps access your microphone", and
  check the Microphone chosen in the app.
- If it moves only a little, speak closer, or raise the level in
  Settings > System > Sound > Input.
- Under the buttons, grey text shows the words being translated. They
  may still change. Once final, they appear in black below and are typed
  or spoken.

Typing mode
-----------
Speak. The English text is typed into the box that has the keyboard
focus, in any app, while you are still speaking. Nothing waits for a
pause.
The text is typed one character at a time, like a person, at the typing
speed in keys per second (12 unless changed, from 0 to 30), with short
pauses after punctuation. At 0 the whole text is entered at once.
The administrator sets the speed in the console of the service device,
under Models > Typing speed. The app follows it.
Use the hotkey (Ctrl+Alt+Space unless you change it) to start and stop
listening, so you never have to click this window. The app does not type
into its own window. Line breaks are typed as spaces, so a chat box is
never sent by accident.
The browser extension uses F8 (Typing) and F9 (Generate Answer). If you
choose F8 or F9 as this app's hotkey, the browser no longer gets that key.

Speech mode
-----------
Speak. The English text is read aloud by Kokoro while you are still
speaking. Whatever became final while the voice was speaking is read next.
While the voice plays, "Ignore the microphone while the voice plays" also
ignores your own words. With headphones or a virtual cable, turn it off.
Choose the voice and its speed. "Play on" chooses the output device.
For the other people in a call to hear the voice, install a virtual audio
cable (for example VB-Audio Virtual Cable), choose "CABLE Input" under
"Play on", and choose "CABLE Output" as the microphone in the meeting app.
"Ignore the microphone while the voice plays" keeps the app from
translating its own voice when it plays on your speakers.

Languages
---------
"I speak" is the language you speak. Choose it rather than "Detect
automatically": detection takes about twice as long. The text and voice
are always English, because Whisper translates into English only.

Where it runs
-------------
- Service device: your audio goes to the service device, which returns the
  text and the voice. Nothing is stored there.
- This computer: Whisper and Kokoro run here, on the processor. Whisper
  Large V3 is slow on most computers; Whisper Small is faster and less
  accurate.

Known limits
------------
- A window that runs as administrator accepts typing only when this app
  also runs as administrator.
- Words are typed about one translation pass after you say them: about
  1 second with Whisper Small. Larger models take longer per pass, so
  the text trails your voice by more.
- Every sound goes to Whisper: nothing detects speech or silence. For
  silence and room noise Whisper writes text by itself. The app drops a
  few such sentences, such as "Thank you for watching!", but others, such
  as "I'm sorry, but I'm sorry.", are typed. Use the hotkey to stop
  listening while you are not speaking.
- Japanese and English order words differently, so Whisper sometimes
  waits for more of the sentence. The text can then trail you by 10
  seconds or more.
