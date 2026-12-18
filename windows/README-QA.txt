Video Chat Assistant · Questions & answers for Windows
======================================================

The browser extension's job, for meeting apps on the desktop (Zoom, Teams,
Skype, Discord, WhatsApp…): while support runs, what the other person
says becomes text on the service device. Their questions and the answers
to give show in a Questions & answers window. The window stays on top of
the meeting and can be made see-through.

It is a different program from the translator (start.bat). Both are in
this folder and share one installation.

Install and start
-----------------
1. Install Python 3.10 to 3.13 from python.org. Keep "tcl/tk and IDLE"
   selected.
2. Run install-qa.bat. It installs what install.bat installs, the
   packages in requirements-qa.txt, and PyAV for Capture-Video. If PyAV
   does not install, the rest still works; run install-qa.bat again later.
   A copy installed before Capture-Video needs install-qa.bat once more.
3. Run start-qa.bat. If something is missing, it runs install-qa.bat
   first.

The tray (notification area)
----------------------------
The program runs as an icon in the notification area, next to the clock.
Windows may put it behind the ^ arrow there. Drag it out to keep it in
view. The icon is green, and red while support runs.
- Click the icon to show Questions & answers.
- Right-click it for Start support or Stop support, Make the window solid,
  Sign out and Quit.
- Hide, at the top right of the window, puts it back in the tray. So does
  closing the window. Quit is only in the tray menu.
The first time, the window opens to sign in. After that the program starts
in the tray.

Sign in
-------
Enter the service device URL, your name and your password. The URL is
filled in when the folder came from the console's Windows download. The
password is not saved; the session lasts 7 days. When the account's
"Start support" setting is Admin approval, a computer the account has not
used before waits until the administrator allows it in the console.
Use the name you sign in to the website with. An operator account made in
the console has a generated sign-in name that starts with op_. The
administrator sees it when setting the operator's password (Reset
password), and the operator signs in with that name and that password.

Using it with the browser extension
-----------------------------------
Both can be signed in to the same account at once, and both show the same
questions and answers. An answer asked for in one appears in the other.
The service device runs one call per account at a time. When support runs
in the extension, the window says so; stop it there before starting it
here, and the other way round.

Start support
-------------
Press Start support, in the window or in the tray menu. It does not ask for
the password: signing in already did. The program then sends what this
computer's speakers play to the service device. That is the other person
in the meeting, as a browser tab's sound is for the extension. It never
opens the microphone, and it changes no sound setting. While it listens, a small bar next to the button
moves with the call's sound. If the call plays through headphones or
another device, choose it under Settings > Call audio from.
Start support begins a new case, unless a case was picked under Video
chat case: then it continues that case, each time, so one meeting can go
on over several runs. New starts a fresh case, and the next Start support
goes on in it. This works as in the extension and on the website.

The window
----------
- Transparency, under the title bar: drag it while the meeting runs.
  0 % is solid. At 80 % the meeting shows through the text. If the window
  gets hard to find, choose Make the window solid in the tray menu.
- Text size, Spacing and Always on top are next to it. Spacing is the
  room between the question and its answer, and between the questions
  and answers of the conversation. Settings has
  the theme (dark
  or light), the account's Answer generation and Answer length, the call
  audio and the keys. Answer generation and Answer length are the same
  settings as in the extension and the console.
- The latest question is at the top and its answer below. While the
  other person speaks, their words show in the question's place as they
  are recognized, in italics with a cursor, until they become the
  question. Code in an answer shows as code. The answer and
  the conversation always show a scroll bar; a long question shows one
  too.
- A line divides the question from its answer. Drag it to give either
  more room. With Fit question and answer automatically (in Settings, on
  unless switched off), the question has the room while the other
  person speaks and while their question waits for its answer; once the
  answer comes, the question is one line and the answer has the rest.
  When the other person talks again, even while an answer is still being
  written, their words take the room back at once. The answer goes on
  being written, and saved, in Conversation. When their words become the
  next question, or Generate Answer or Ask asks one, the answer still
  being written stops. It keeps what it wrote, marked "Stopped for the
  next question", and the new answer is written. A line you drag stays
  where you put it until the view changes. Switched off, the line stays
  where you put it.
- The extension's overlay and windows, the website's Home page and its
  Open window look and work like this window.
- Conversation, on the right, lists every question and answer of the case.
  Click a question to read it again; Back to the latest returns. Hide
  conversation gives the answer the whole width.
- The box at the bottom: Enter asks the question typed there, and
  Shift+Enter starts a new line.
  Insert puts the text in as the answer to the latest question, in place of
  the model's answer.
  Typing types it into the app you used last, like a person, at the typing
  speed set on the service device. Line breaks are typed as Shift+Enter.
  Esc stops it.
  Generate Answer answers what has been said so far. It shows in Manual,
  or while something waits for an answer.
- Pictures, recordings and videos can go in the question with its text.
  Each shows above the box with a small picture or a sign and its name;
  × takes it out again. A question carries up to 10 files. Ask waits
  until they are uploaded, and a question can be files alone. The model
  sees the pictures; a recording reaches it as what was said in it, and a
  video as what was said and four still pictures of it.
  Add file picks pictures (PNG, JPEG, GIF, WebP), recordings or videos on
  this computer, several at once. Ctrl+V in the box pastes a copied
  picture or copied files.
  Capture-Image puts a picture of one program in the question: the
  program you clicked in last (the one Typing types into), never this
  window. It is taken as the program draws itself, also where other
  windows cover it. A minimized program is not taken; show it first.
  Under Settings > Capture, choose Entire screen to take every screen
  instead; the window then steps out of the picture for a moment.
  Capture-Audio records what this computer's speakers play, the meeting
  included, never the microphone. Capture-Video records the same program
  (or every screen, with Entire screen) and that sound. If the program is
  closed while it records, the video ends and keeps what was recorded. Press it to start; it shows Stop and the time while it
  records. Press Stop to put the recording in the question. A recording
  stops by itself after 2 minutes. It runs beside Start support and does
  not change what support sends.
- The case bar, under the top bar, has Video chat case, Save as text,
  New and Delete case. Video chat case lists the account's cases, newest
  first, with when each began and how many questions it has. Pick one
  to read it again: it opens in every window of the account (the
  website, the extension, this program), questions go to it, and Start
  support continues it. The picker and the status line say which case
  Start support continues; when it is not the case on screen, pick that
  case from the list to continue it. While support runs, a picked case
  is shown in this window only, and support goes on in its own case;
  after support stops, pick it again to open it.
  Save as text, New and Delete case work as in the console. Delete case
  is on the right, apart from the others, and asks first.

Keys in every app
-----------------
Ctrl+F8 is Typing and Ctrl+F9 is Generate Answer, from any app, so you
never have to click this window. In this window, F8 and F9 do the same.
F8 and F9 alone belong to the browser extension. If you choose them under
Settings, the browser no longer gets them.

Known limits
------------
- A window that runs as administrator accepts typing only when this
  program also runs as administrator.
- Files cannot be dragged into the box. Use Add file or Ctrl+V.
- Sound that the meeting app sends straight to a device other than the
  chosen speakers is not heard, by support or by Capture-Audio and
  Capture-Video. Choose that device under Call audio from.
- The console's Windows download is the Python source of this folder.
  After build.bat, it serves the built translator instead, which does not
  include Questions & answers.
