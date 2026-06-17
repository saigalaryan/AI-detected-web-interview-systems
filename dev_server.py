import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"


def open_log(name: str):
    return (ROOT / name).open("a", encoding="utf-8")


def start_backend():
    return subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            "8000",
        ],
        cwd=BACKEND,
        stdout=open_log("backend-server.log"),
        stderr=open_log("backend-server.err.log"),
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )


def start_frontend():
    return subprocess.Popen(
        ["npm.cmd", "run", "dev:local"],
        cwd=FRONTEND,
        stdout=open_log("frontend-server.log"),
        stderr=open_log("frontend-server.err.log"),
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )


def main():
    processes = {
        "backend": start_backend(),
        "frontend": start_frontend(),
    }

    print("Backend:  http://127.0.0.1:8000/health", flush=True)
    print("Frontend: http://127.0.0.1:3000", flush=True)

    try:
        while True:
            time.sleep(2)
            for name, process in list(processes.items()):
                if process.poll() is not None:
                    print(f"{name} exited; restarting", flush=True)
                    processes[name] = start_backend() if name == "backend" else start_frontend()
    except KeyboardInterrupt:
        for process in processes.values():
            if process.poll() is None:
                process.terminate()


if __name__ == "__main__":
    main()
