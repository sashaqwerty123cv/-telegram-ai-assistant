"""Windows PC agent scaffold.

This intentionally does not execute commands or contact a server yet.
The authenticated server protocol and command allowlist must be implemented
and reviewed before remote control is enabled.
"""
import os
import platform
import sys


def main() -> int:
    if platform.system() != "Windows":
        print("This prototype is intended to run on Windows 10/11.")
        return 1

    print(f"Detected Windows host: {platform.version()}")
    if not os.environ.get("PC_AGENT_URL") or not os.environ.get("PC_AGENT_SECRET"):
        print("Setup is not complete: PC_AGENT_URL and PC_AGENT_SECRET are not configured.")
        print("No network connection or PC actions were performed.")
        return 2

    print("Configuration detected.")
    print("Remote control is not enabled in this scaffold; no commands will be polled or executed.")
    print("Wait for the authenticated server protocol implementation before using this agent.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
