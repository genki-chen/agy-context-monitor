#!/usr/bin/env python3
"""Package the extension with the Python standard library."""

import json
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
VSIX_NS = "http://schemas.microsoft.com/developer/vsx-schema/2011"
OPC_NS = "http://schemas.openxmlformats.org/package/2006/content-types"


def xml(element):
    return ET.tostring(element, encoding="utf-8", xml_declaration=True)


def manifest(package):
    root = ET.Element("PackageManifest", Version="2.0.0", xmlns=VSIX_NS)
    metadata = ET.SubElement(root, "Metadata")
    ET.SubElement(
        metadata, "Identity", Language="en-US", Id=package["name"],
        Version=package["version"], Publisher=package["publisher"],
    )
    ET.SubElement(metadata, "DisplayName").text = package["displayName"]
    ET.SubElement(metadata, "Description").text = package["description"]
    ET.SubElement(metadata, "Categories").text = ",".join(package["categories"])
    properties = ET.SubElement(metadata, "Properties")
    for name, value in (
        ("Engine", package["engines"]["vscode"]),
        ("ExtensionKind", ",".join(package["extensionKind"])),
        ("ExecutesCode", "true"),
    ):
        ET.SubElement(properties, "Property", Id=f"Microsoft.VisualStudio.Code.{name}", Value=value)
    ET.SubElement(metadata, "License").text = "extension/LICENSE"
    targets = ET.SubElement(root, "Installation")
    ET.SubElement(targets, "InstallationTarget", Id="Microsoft.VisualStudio.Code")
    ET.SubElement(root, "Dependencies")
    assets = ET.SubElement(root, "Assets")
    for asset_type, filename in (
        ("Microsoft.VisualStudio.Code.Manifest", "package.json"),
        ("Microsoft.VisualStudio.Services.Content.Details", "README.md"),
        ("Microsoft.VisualStudio.Services.Content.License", "LICENSE"),
    ):
        ET.SubElement(assets, "Asset", Type=asset_type,
                      Path=f"extension/{filename}", Addressable="true")
    return xml(root)


def content_types():
    root = ET.Element("Types", xmlns=OPC_NS)
    for suffix, mime in (
        ("vsixmanifest", "text/xml"), ("json", "application/json"),
        ("js", "application/javascript"), ("md", "text/markdown"),
    ):
        ET.SubElement(root, "Default", Extension=suffix, ContentType=mime)
    ET.SubElement(root, "Override", PartName="/extension/LICENSE", ContentType="text/plain")
    return xml(root)


def main():
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    output = ROOT / "dist" / f'{package["name"]}-{package["version"]}.vsix'
    output.parent.mkdir(exist_ok=True)
    files = [
        ROOT / name for name in ("package.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md")
    ]
    files.extend(sorted((ROOT / "src").rglob("*.js")))
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types())
        archive.writestr("extension.vsixmanifest", manifest(package))
        for path in files:
            archive.write(path, f"extension/{path.relative_to(ROOT).as_posix()}")
    print(output.relative_to(ROOT))


if __name__ == "__main__":
    main()
