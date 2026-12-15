"""Read the visible guest button's physical bounds from a UI Automator hierarchy."""

import json
import re
import sys
import xml.etree.ElementTree as ET


def bounds(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if match:
        left, top, right, bottom = map(int, match.groups())
        if left < right and top < bottom:
            return left, top, right, bottom
    return None


def guest_bounds(tree):
    package = sys.argv[1] if len(sys.argv) > 1 else "com.pdaowallet"
    label = "Explore privately without sign-in"
    candidates = {}
    for view in tree.iter("node"):
        if (view.get("package") != package or view.get("class") != "android.webkit.WebView"
                or view.get("visible-to-user") == "false"):
            continue
        view_box = bounds(view)
        for button in view.iter("node"):
            if (button.get("class") != "android.widget.Button" or button.get("package") != package
                    or button.get("enabled") != "true" or button.get("clickable") != "true"
                    or button.get("visible-to-user") == "false"):
                continue
            labels = {button.get(key) for key in ("text", "content-desc") if button.get(key)}
            if not labels:
                labels = {child.get(key) for child in button.iter("node") for key in ("text", "content-desc")
                          if child.get(key)}
            if labels != {label}:
                continue
            box = bounds(button)
            if (view_box and box and view_box[0] <= box[0] and view_box[1] <= box[1]
                    and box[2] <= view_box[2] and box[3] <= view_box[3]):
                candidates[button] = box
    return {"count": len(candidates), "bounds": next(iter(candidates.values())) if len(candidates) == 1 else None}


if __name__ == "__main__":
    print(json.dumps(guest_bounds(ET.parse(sys.stdin))))
