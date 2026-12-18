Install the transparent Q&A window
==================================

Run this on the computer where you use the Chrome extension. Each desktop
user can install their own copy. You need desktop Chrome or Chromium and
Python with venv and pip. Python 3.12 is a suitable choice.

1. Extract the entire extension download. Load the extension in Chrome.
   At chrome://extensions, turn on Developer mode and copy the 32-letter ID
   shown for Video Chat Assistant.

2. Open a terminal in this window-helper folder. Run the command for your
   system, replacing EXTENSION_ID with the ID you copied.

   Windows             py -3 install.py EXTENSION_ID
   macOS or Linux      python3 install.py EXTENSION_ID

   The installer downloads PySide6 and registers the window with Chrome and
   Chromium for your desktop account. The window and its Python environment
   live in your user application data, outside the unpacked extension.

3. In the extension, choose a transparency above 0 % and click
   "Open in own window". Place the window over another app to see through
   it. Set the transparency back to 0 % in the extension or the window
   to make it solid again.
   On Linux, use a desktop with compositing enabled.

If Qt reports that its "xcb" platform plugin could not load on Linux, the
desktop needs Qt's X11 libraries. On Ubuntu 24.04 these include
libxcb-cursor0, libxcb-icccm4, libxcb-keysyms1 and libxkbcommon-x11-0.

After updating the extension, close its Q&A window and rerun the installer
from the updated download. If you moved or reinstalled the unpacked
extension, copy its current ID. To register multiple copies, include each
ID on the same command line, separated by spaces.
