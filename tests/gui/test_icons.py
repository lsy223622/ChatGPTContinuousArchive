"""Preserve the archive icon artwork at each Windows icon size."""
import unittest
from pathlib import Path

from PIL import Image


class IconTests(unittest.TestCase):
    def test_every_ico_size_has_a_short_final_line(self):
        with Image.open(Path(__file__).resolve().parents[2] / "gui/cca.ico") as source:
            for size in source.ico.sizes():
                with self.subTest(size=size):
                    frame = source.ico.getimage(size).convert("RGBA")

                    def line_width(y):
                        return sum(
                            min(frame.getpixel((x, round(y * size[1])))[:3]) > 150
                            and frame.getpixel((x, round(y * size[1])))[3] > 128
                            for x in range(size[0])
                        )

                    first = line_width(0.37)
                    last = line_width(0.74)
                    self.assertGreater(first, 0)
                    self.assertGreater(last, first * 0.45)
                    self.assertLess(last, first * 0.8)
