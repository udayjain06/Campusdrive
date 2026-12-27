"""Render the submission diagram locally with Pillow. No network access is used."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
SCALE = 2
im = Image.new("RGB", (1600 * SCALE, 1120 * SCALE), "#f4f7fb")
draw = ImageDraw.Draw(im)
font_dir = Path("C:/Windows/Fonts")
regular = font_dir / "segoeui.ttf"
bold = font_dir / "segoeuib.ttf"


def coords(values):
    return tuple(round(v * SCALE) for v in values)


def box(rect, fill, outline, radius=18, width=2):
    draw.rounded_rectangle(coords(rect), radius=radius * SCALE, fill=fill,
                           outline=outline, width=width * SCALE)


def label(x, y, value, size=22, color="#172b4d", heavy=False):
    font = ImageFont.truetype(str(bold if heavy else regular), size * SCALE)
    draw.text(coords((x, y)), value, font=font, fill=color, anchor="lt")


def line(points, color, width=4):
    draw.line([coords(p) for p in points], fill=color, width=width * SCALE, joint="curve")
    x, y = points[-1]
    px, py = points[-2]
    if x > px:
        arrow = [(x, y), (x - 12, y - 7), (x - 12, y + 7)]
    elif x < px:
        arrow = [(x, y), (x + 12, y - 7), (x + 12, y + 7)]
    elif y > py:
        arrow = [(x, y), (x - 7, y - 12), (x + 7, y - 12)]
    else:
        arrow = [(x, y), (x - 7, y + 12), (x + 7, y + 12)]
    draw.polygon([coords(p) for p in arrow], fill=color)


def card(rect, title, lines, tint="#ffffff", border="#cbd5e1"):
    box(rect, tint, border)
    x, y, _, _ = rect
    label(x + 20, y + 18, title, 25, heavy=True)
    for i, text in enumerate(lines):
        label(x + 20, y + 55 + 27 * i, text, 19, "#40536d")


label(55, 40, "CampusDrive", 44, heavy=True)
label(55, 98, "Architecture  /  Private multi-tenant file vault", 25, "#40536d")
box((475, 155, 1035, 720), "#e8efff", "#a9bfe9", 22)
label(500, 174, "VERCEL  /  PaaS", 19, "#254b99", True)
box((1110, 155, 1550, 720), "#e7f6ef", "#a8d6bc", 22)
label(1135, 174, "SUPABASE  /  MANAGED", 19, "#236447", True)

card((55, 255, 395, 415), "User / browser", ["Sign in and manage files", "Upload, preview, share"])
card((500, 215, 1010, 345), "Static frontend", ["HTML, CSS and JavaScript", "Vercel CDN"])
card((500, 425, 1010, 650), "Serverless API", ["Verify JWT and tenant membership", "Prepare signed upload and complete", "Validate bytes and SHA-256", "Authorize downloads and share links"])
card((1135, 215, 1525, 320), "Authentication", ["Email/password and JWTs"])
card((1135, 350, 1525, 495), "PostgreSQL + RLS", ["Tenant membership and records", "Quota, versions, deduplication"])
card((1135, 545, 1525, 685), "Private Storage", ["Signed upload destination", "Tenant file objects"])

line([(395, 285), (500, 285)], "#315fc4")
label(405, 250, "UI", 17, "#254b99", True)
line([(395, 385), (448, 385), (448, 465), (500, 465)], "#315fc4")
label(399, 472, "API", 17, "#254b99", True)
line([(1010, 273), (1135, 273)], "#315fc4")
label(1024, 238, "Auth", 17, "#254b99", True)
line([(1010, 450), (1135, 450)], "#315fc4")
label(1021, 415, "RLS", 17, "#254b99", True)
line([(1010, 530), (1070, 530), (1070, 610), (1135, 610)], "#315fc4")
label(1015, 505, "Read / copy", 14, "#254b99", True)

line([(220, 415), (220, 800), (1330, 800), (1330, 685)], "#16804d", 5)
box((435, 769, 1000, 828), "#e7f6ef", "#a8d6bc", 12)
label(454, 787, "Signed PUT: browser to private Storage", 22, "#17633f", True)
label(55, 858, "Upload and share flows", 27, heavy=True)
box((55, 907, 780, 1055), "#ffffff", "#cbd5e1")
label(77, 927, "01  Signed upload", 23, "#254b99", True)
label(77, 964, "Browser requests authorization from API, uploads to Storage,", 19, "#40536d")
label(77, 991, "then asks API to validate and register the file in PostgreSQL.", 19, "#40536d")
box((810, 907, 1550, 1055), "#ffffff", "#cbd5e1")
label(832, 927, "02  Share-link download", 23, "#254b99", True)
label(832, 964, "Recipient opens /s/{token}; API checks expiry in PostgreSQL,", 19, "#40536d")
label(832, 991, "reads the private object and streams it to the recipient.", 19, "#40536d")

target = ROOT / "docs" / "architecture.png"
target.parent.mkdir(parents=True, exist_ok=True)
im.save(target, optimize=True)
print(target)
