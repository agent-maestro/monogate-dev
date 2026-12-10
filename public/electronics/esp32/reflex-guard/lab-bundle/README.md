# Reflex Lab 01 Local Lab Bundle

This folder is the learner-facing hardware dashboard launcher for Reflex Lab 01.

The web course and simulator run in the browser, and so does the live ESP32
dashboard now: Chrome or Edge reads the board over USB. The Windows app and the
Python dashboard in this folder are still here if you prefer them.

## Quick Start

Use Chrome or Edge, on Windows or Mac. Safari and Firefox cannot read a USB
serial port.

1. Upload the course sketch from Arduino IDE, then close its Serial Monitor:
   only one program can use the port at a time.

2. Plug in the ESP32 with a data-capable USB cable.

3. Open the dashboard:

```text
https://monogate.dev/electronics/esp32/reflex-guard/dashboard/live-board.html
```

4. Click `Connect ESP32` and pick the port that names CP210x, CH340 or USB
   Serial (Windows shows a COM number; a Mac shows usbserial, SLAB_USBtoUART or
   wchusbserial).

The status turns green and frames count up, about 18 a second. Nothing is
installed; frames stay in your browser, and a capture is saved to your
Downloads folder. Next visit, the browser remembers the board and connects by
itself.

Uploading a new sketch? Click `Disconnect ESP32` first, upload, then connect
again.

Mac instructions follow the standard Chrome or Edge workflow and are pending a
Monogate bench-verified Mac run.

## Other Ways To Run The Dashboard

### Windows App

1. Plug in the ESP32 with a data-capable USB cable.

2. Double-click `MonogateDashboard.exe` if it is present.

3. If you do not see the exe, double-click `start-reflex-dashboard.bat`.

4. Wait for the browser to open:

```text
http://127.0.0.1:5191/live-board
```

The dashboard scans for the ESP32 automatically. If Windows is still assigning
the USB port, wait about 5 seconds and click `Scan Again`.

### Mac, From Terminal

The one-click launcher is Windows-only in this release. On Mac, run the same
dashboard directly from Terminal:

```bash
python3 -m pip install pyserial
python3 electronics/dashboards/esp32-arduino/dashboard.py
```

The dashboard will try to auto-detect common ESP32 serial adapters. If needed,
advanced users can still pass a specific port such as
`--port /dev/cu.usbserial-0001 --baud 115200`.

Then open Chrome or Edge:

```text
http://127.0.0.1:5191/live-board
```

## Optional Port Override

For the Windows launcher, from PowerShell:

```powershell
$env:MG_SERIAL_PORT = "COM7"
.\courses\001-guarded-reflex-loops\lab-bundle\start-reflex-dashboard.ps1
```

Optional baud override:

```powershell
$env:MG_SERIAL_BAUD = "115200"
```

## What The Launcher Starts

The launcher starts:

```powershell
MonogateDashboard.exe
```

If the exe is not present, the launcher falls back to:

```powershell
python dashboards\esp32-arduino\dashboard.py --port auto --baud 115200
```

Then it opens the live serial dashboard.

On Mac, the manual `python3 ... dashboard.py` command starts the same dashboard.

## Evidence Outputs

From the dashboard, export:

- JSONL trace;
- replay HTML;
- graph PNG or screenshot;
- evidence packet starter.

Those outputs become part of the course evidence packet.

## Boundary

The web dashboard is a page on monogate.dev, but the board is read inside your
browser: serial data is not uploaded. The Windows app and the Python dashboard
are local lab helpers, not cloud software, and do not upload serial data
either. None of them certifies hardware behavior.
