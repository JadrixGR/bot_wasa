import sys
from core.observer_service import ObserverService
from core.repository import Repository

if __name__ == "__main__":
    if "--stop" in sys.argv:
        Repository().set_state("stop", True)
    else:
        ObserverService().run()
