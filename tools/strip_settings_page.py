from pathlib import Path

path = Path(r"C:\Users\nico\Desktop\private_dev\personal\plugins\dsh-persona\client.js")
text = path.read_text(encoding="utf-8")
start_marker = "    function PersonaSettings(props) {"
end_marker = "    // ---------------------------------------------------------------------\n    // Client plugin entry"
start = text.index(start_marker)
end = text.index(end_marker, start)
text = text[:start] + text[end:]
path.write_text(text, encoding="utf-8")
print("removed", end - start, "chars")
