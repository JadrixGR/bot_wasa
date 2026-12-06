"""Mantiene el Chrome propio renderizando sin ocupar el escritorio.

Minimizar u ocultar Chrome elimina su documento de accesibilidad al recargar.
Este modo conserva una ventana normal fuera del área visible, sin activarla.
El llamador debe proporcionar exclusivamente HWND de sus perfiles verificados.
"""
import win32api
import win32con
import win32gui


CHROME_BACKGROUND_ARGUMENTS = [
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
]


class WindowBackground:
    def __init__(self, gui=None, metric=None):
        self.gui = gui or win32gui
        self.metric = metric or win32api.GetSystemMetrics
        self.originals = {}

    def _desktop(self):
        x = self.metric(win32con.SM_XVIRTUALSCREEN)
        y = self.metric(win32con.SM_YVIRTUALSCREEN)
        return x, y, x + self.metric(win32con.SM_CXVIRTUALSCREEN), y + self.metric(win32con.SM_CYVIRTUALSCREEN)

    def _normal_rectangle(self, hwnd):
        rectangle = self.gui.GetWindowRect(hwnd)
        if self.gui.IsIconic(hwnd):
            rectangle = self.gui.GetWindowPlacement(hwnd)[4]
        left, top, right, bottom = rectangle
        x, y, end_x, end_y = self._desktop()
        if right > x and bottom > y and left < end_x and top < end_y and right - left > 300 and bottom - top > 200:
            return rectangle
        # An earlier process may have left this profile outside the desktop.
        width = min(1200, max(400, self.metric(win32con.SM_CXSCREEN) - 80))
        height = min(850, max(300, self.metric(win32con.SM_CYSCREEN) - 100))
        return 40, 40, 40 + width, 40 + height

    def apply(self, hwnd, background):
        if background:
            if hwnd not in self.originals:
                self.originals[hwnd] = {
                    "style": self.gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE) & ~win32con.WS_EX_NOACTIVATE,
                    "rectangle": self._normal_rectangle(hwnd),
                }
            original = self.originals[hwnd]
            style = self.gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
            if not style & win32con.WS_EX_NOACTIVATE:
                self.gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, style | win32con.WS_EX_NOACTIVATE)
            # Relinquish focus if this owned window was active before hiding it.
            # Windows chooses the next window; we never activate another app.
            if self.gui.GetForegroundWindow() == hwnd:
                self.gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
            if self.gui.IsIconic(hwnd) or not self.gui.IsWindowVisible(hwnd):
                self.gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
            x, y, end_x, _ = self._desktop()
            left, top, right, bottom = original["rectangle"]
            width, height = right - left, bottom - top
            position = (end_x + 64, y, end_x + 64 + width, y + height)
            if self.gui.GetWindowRect(hwnd) != position:
                self.gui.SetWindowPos(hwnd, win32con.HWND_BOTTOM, position[0], position[1], width, height,
                                      win32con.SWP_NOACTIVATE | win32con.SWP_NOZORDER | win32con.SWP_NOOWNERZORDER)
            return {"mode": "background", "minimized": bool(self.gui.IsIconic(hwnd))}
        original = self.originals.pop(hwnd, None)
        if original is None:
            # Recover a window left offscreen by an earlier observer process.
            rectangle=self._normal_rectangle(hwnd)
            style=self.gui.GetWindowLong(hwnd,win32con.GWL_EXSTYLE)
            if rectangle!=self.gui.GetWindowRect(hwnd) or style & win32con.WS_EX_NOACTIVATE:
                original={"style":style & ~win32con.WS_EX_NOACTIVATE,"rectangle":rectangle}
        if original:
            self.gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, original["style"])
            self.gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
            left, top, right, bottom = original["rectangle"]
            self.gui.SetWindowPos(hwnd, win32con.HWND_TOP, left, top, right - left, bottom - top,
                                  win32con.SWP_NOACTIVATE | win32con.SWP_NOOWNERZORDER)
        elif self.gui.IsIconic(hwnd):
            self.gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
        return {"mode": "visible", "minimized": bool(self.gui.IsIconic(hwnd))}
