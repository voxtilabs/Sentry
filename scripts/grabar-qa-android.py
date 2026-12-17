"""Graba únicamente una sesión de QA consentida. Requiere ADB y ffmpeg en el PC."""
import datetime
import os
from pathlib import Path
import re
import subprocess
import time


def adb(*args):
    return subprocess.check_output(["adb", *args], stdin=subprocess.DEVNULL, timeout=5)


def en_prueba():
    actual = adb("shell", "dumpsys", "window").decode(errors="replace")
    return re.search(r"mCurrentFocus=Window\{[^\n]* com\.voxtilabs\.sentrycore\.qa/", actual)


def grabar():
    if not en_prueba():
        raise SystemExit("Abre SentryCore QA en el Android de prueba autorizado.")
    print("Grabación local visible, máximo 60 s. Usa solo datos ficticios y bloquea notificaciones.")
    if input("Con permiso de quien usa el equipo, escribe GRABAR para comenzar: ") != "GRABAR":
        return
    os.umask(0o077)
    destino = Path.home() / ("SentryCore-QA-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S") + ".mp4")
    # Comprobar antes y después de cada fotograma. No volcar pantallas de otras apps.
    inicio = time.monotonic()
    print("Grabando. Ctrl+C para detener.", flush=True)
    with subprocess.Popen([
        "ffmpeg", "-nostdin", "-loglevel", "error", "-n", "-use_wallclock_as_timestamps", "1",
        "-f", "image2pipe", "-vcodec", "png", "-i", "-", "-an", "-vf",
        "crop=iw:ih*0.90:0:ih*0.05,scale=540:-2", "-r", "10", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(destino),
    ], stdin=subprocess.PIPE) as video:
        try:
            while time.monotonic() - inicio < 60 and en_prueba():
                foto = adb("exec-out", "screencap", "-p")
                if not en_prueba():
                    break
                video.stdin.write(foto)
        except (KeyboardInterrupt, subprocess.SubprocessError):
            pass
        finally:
            video.stdin.close()
    if video.returncode:
        raise SystemExit("La grabación terminó sin vídeo válido.")
    print(destino)


if __name__ == "__main__":
    grabar()
