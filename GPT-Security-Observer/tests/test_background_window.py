import unittest
import win32con
from core.background_window import WindowBackground, CHROME_BACKGROUND_ARGUMENTS


class FakeWindows:
    def __init__(self):
        self.style = 256
        self.rectangle = (30, 40, 1030, 840)
        self.minimized = False
        self.visible = True
        self.foreground = 99
        self.calls = []

    def GetWindowLong(self, hwnd, kind): return self.style
    def GetWindowRect(self, hwnd): return self.rectangle
    def IsIconic(self, hwnd): return self.minimized
    def IsWindowVisible(self, hwnd): return self.visible
    def GetForegroundWindow(self): return self.foreground
    def GetWindowPlacement(self, hwnd): return (0, 2, (0, 0), (0, 0), (30, 40, 1030, 840))
    def SetWindowLong(self, hwnd, kind, value):
        self.calls.append(("style", hwnd, value)); self.style = value
    def ShowWindow(self, hwnd, command):
        self.calls.append(("show", hwnd, command))
        self.minimized = command == win32con.SW_MINIMIZE
        self.visible = True
        if self.minimized: self.foreground = 99
    def SetWindowPos(self, hwnd, order, x, y, width, height, flags):
        self.calls.append(("position", hwnd, flags))
        self.rectangle = (x, y, x + width, y + height)


class BackgroundWindowTests(unittest.TestCase):
    def manager(self, windows):
        values = {win32con.SM_XVIRTUALSCREEN: -1920, win32con.SM_YVIRTUALSCREEN: 0,
                  win32con.SM_CXVIRTUALSCREEN: 3840, win32con.SM_CYVIRTUALSCREEN: 1080,
                  win32con.SM_CXSCREEN: 1920, win32con.SM_CYSCREEN: 1080}
        return WindowBackground(windows, values.__getitem__)

    def test_moves_only_supplied_window_and_restores_style_and_rectangle(self):
        windows = FakeWindows(); manager = self.manager(windows)
        original = windows.rectangle
        self.assertEqual(manager.apply(7, True)["mode"], "background")
        self.assertEqual(windows.rectangle[0], 1984)
        self.assertTrue(windows.style & win32con.WS_EX_NOACTIVATE)
        self.assertFalse(windows.minimized)
        calls = len(windows.calls); manager.apply(7, True)
        self.assertEqual(len(windows.calls), calls, "no repeated moves after placement")
        manager.apply(7, False)
        self.assertEqual(windows.rectangle, original)
        self.assertEqual(windows.style, 256)
        self.assertTrue(all(call[1] == 7 for call in windows.calls))
        self.assertTrue(all(call[2] & win32con.SWP_NOACTIVATE for call in windows.calls if call[0] == "position"))

    def test_restores_minimized_window_for_accessibility_and_relinquishes_own_focus(self):
        windows = FakeWindows(); windows.minimized = True; windows.foreground = 7
        windows.rectangle = (-32000, -32000, -31800, -31900)
        manager = self.manager(windows); manager.apply(7, True)
        self.assertFalse(windows.minimized)
        self.assertNotEqual(windows.foreground, 7)
        manager.apply(7, False)
        self.assertEqual(windows.rectangle, (30, 40, 1030, 840))
        self.assertIn("--disable-features=CalculateNativeWinOcclusion", CHROME_BACKGROUND_ARGUMENTS)

    def test_old_offscreen_rectangle_gets_visible_fallback(self):
        windows = FakeWindows(); windows.rectangle = (7000, 0, 8000, 800)
        manager = self.manager(windows); manager.apply(7, True); manager.apply(7, False)
        self.assertEqual(windows.rectangle[:2], (40, 40))

    def test_show_recovers_an_offscreen_window_left_by_another_run(self):
        windows=FakeWindows();windows.rectangle=(7000,0,8000,800)
        windows.style|=win32con.WS_EX_NOACTIVATE
        self.manager(windows).apply(7,False)
        self.assertEqual(windows.rectangle[:2],(40,40))
        self.assertFalse(windows.style & win32con.WS_EX_NOACTIVATE)


if __name__ == "__main__": unittest.main()
