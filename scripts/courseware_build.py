"""Build offline, lossless keyframes and manifests for the classroom decks.

Only the Python standard library reads the PPTX packages and writes manifests.
The default auto renderer prefers LibreOffice Impress headless PDF export,
rasterised by Poppler pdftocairo, so Windows CI can reproduce the build with
external tools supplied through CLI flags, environment variables, PATH, or the
read-only build/tools bundle. Microsoft PowerPoint COM remains an optional
local fidelity comparison backend. cwebp is the external WebP encoder; no tool
binaries are vendored in the source tree.
"""
from __future__ import annotations

import argparse
import collections
import dataclasses
from array import array
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import struct
import subprocess
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Iterable, Mapping, Sequence


P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
OUTPUT_WIDTH = 1920
BUILD_MANIFEST_NAME = "_build-manifest.json"
REPORT_NAME = "build-report.json"
ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
TRANSITION_MS = {"fast": 250, "med": 500, "slow": 1000}
DEFAULT_TRANSITION_MS = 500
SHAPE_TAGS = {"sp", "pic", "graphicFrame", "grpSp", "cxnSp", "contentPart"}


class CoursewareError(Exception):
    """Base error for a build that cannot be completed faithfully."""


class CatalogError(CoursewareError):
    pass


class ToolUnavailableError(CoursewareError):
    pass


class RenderError(CoursewareError):
    pass


class UnsupportedEffectError(CoursewareError):
    """An animation or transition outside the deliberately small first cut."""

    def __init__(self, source: str | Path, slide_number: int | str, node_id: str | int, detail: str):
        self.source_name = Path(source).name
        self.slide_number = slide_number
        self.node_id = str(node_id)
        self.detail = detail
        super().__init__(
            f"{self.source_name}: slide {slide_number}, node {node_id}: unsupported {detail}"
        )


def _q(namespace: str, local: str) -> str:
    return f"{{{namespace}}}{local}"


def _local(element_or_tag: ET.Element | str) -> str:
    tag = element_or_tag.tag if isinstance(element_or_tag, ET.Element) else element_or_tag
    return tag.rsplit("}", 1)[-1]


def _int_attr(element: ET.Element, name: str) -> int:
    try:
        return int(element.attrib[name])
    except (KeyError, ValueError) as exc:
        raise CoursewareError(f"missing or invalid integer attribute {name!r}") from exc


@dataclasses.dataclass(frozen=True)
class EntranceEffect:
    shape_id: int
    delay_ms: int
    duration_ms: int
    effect: str = "fade"
    node_type: str = "withEffect"
    node_id: str = ""


@dataclasses.dataclass(frozen=True)
class ClickGroup:
    trigger: str
    effects: tuple[EntranceEffect, ...]


@dataclasses.dataclass(frozen=True)
class SlideInfo:
    number: int
    part: str
    shape_ids: tuple[int, ...]
    shape_types: Mapping[int, str]
    fonts: tuple[str, ...]
    transition: Mapping[str, object]
    groups: tuple[ClickGroup, ...]

    @property
    def animated_shape_ids(self) -> frozenset[int]:
        return frozenset(e.shape_id for g in self.groups for e in g.effects)


@dataclasses.dataclass(frozen=True)
class PresentationInfo:
    path: Path
    width_emu: int
    height_emu: int
    width: int
    height: int
    slides: tuple[SlideInfo, ...]

    @property
    def fonts(self) -> tuple[str, ...]:
        ordered: dict[str, None] = {}
        for slide in self.slides:
            for name in slide.fonts:
                ordered.setdefault(name, None)
        return tuple(ordered)


@dataclasses.dataclass(frozen=True)
class CatalogDeck:
    id: str
    title: str
    source: str
    path: Path
    sha256: str


@dataclasses.dataclass(frozen=True)
class RenderTask:
    slide_number: int
    key: str
    visible_shape_ids: frozenset[int]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _parse_relationships(package: zipfile.ZipFile, part: str) -> dict[str, str]:
    rels_part = posixpath.join(posixpath.dirname(part), "_rels", posixpath.basename(part) + ".rels")
    try:
        root = ET.fromstring(package.read(rels_part))
    except KeyError as exc:
        raise CoursewareError(f"missing relationship part {rels_part}") from exc
    return {rel.attrib["Id"]: rel.attrib["Target"] for rel in root if "Id" in rel.attrib and "Target" in rel.attrib}


def _resolve_part(base_part: str, target: str) -> str:
    if target.startswith("/"):
        return posixpath.normpath(target.lstrip("/"))
    return posixpath.normpath(posixpath.join(posixpath.dirname(base_part), target))


def _parse_transition(slide_root: ET.Element, source: Path, number: int) -> dict[str, object]:
    transition = slide_root.find(_q(P_NS, "transition"))
    if transition is None:
        return {"effect": "none", "durationMs": 0}
    children = list(transition)
    if len(children) != 1 or _local(children[0]) != "fade":
        names = ", ".join(_local(child) for child in children) or "empty transition"
        raise UnsupportedEffectError(source, number, "transition", f"page transition ({names}); only fade is supported")
    duration_ms = None
    for attribute, value in transition.attrib.items():
        if _local(attribute) == "dur":
            if not value.isdigit() or int(value) <= 0:
                raise UnsupportedEffectError(source, number, "transition", f"transition duration {value!r}")
            duration_ms = int(value)
    if duration_ms is None:
        speed = transition.attrib.get("spd", "med")
        if speed not in TRANSITION_MS:
            raise UnsupportedEffectError(source, number, "transition", f"transition speed {speed!r}")
        duration_ms = TRANSITION_MS.get(speed, DEFAULT_TRANSITION_MS)
    return {"effect": "fade", "durationMs": duration_ms}


def _delay_of_ctn(ctn: ET.Element, source: Path, slide_number: int, node_id: str) -> tuple[int | None, str | None]:
    conditions = ctn.find(_q(P_NS, "stCondLst"))
    if conditions is None or len(conditions) != 1:
        raise UnsupportedEffectError(source, slide_number, node_id, "timing condition list")
    condition = conditions[0]
    delay = condition.attrib.get("delay")
    event = condition.attrib.get("evt")
    if delay == "indefinite" and event is None:
        return None, None
    if event is not None or delay is None or not delay.isdigit():
        raise UnsupportedEffectError(source, slide_number, node_id, f"timing condition delay={delay!r} event={event!r}")
    return int(delay), None


def _shape_target(container: ET.Element, source: Path, slide_number: int, node_id: str) -> tuple[int, ET.Element]:
    target = container.find("./" + "/".join((_q(P_NS, "cBhvr"), _q(P_NS, "tgtEl"), _q(P_NS, "spTgt"))))
    if target is None or list(target):
        raise UnsupportedEffectError(source, slide_number, node_id, "animation target (only whole shapes/charts are supported)")
    try:
        return int(target.attrib["spid"]), target
    except (KeyError, ValueError) as exc:
        raise UnsupportedEffectError(source, slide_number, node_id, "animation target without a numeric shape id") from exc


def _parse_effect(ctn: ET.Element, source: Path, slide_number: int) -> EntranceEffect:
    node_id = ctn.attrib.get("id", "effect")
    preset_class = ctn.attrib.get("presetClass")
    if preset_class != "entr" or ctn.attrib.get("presetID") != "10" or ctn.attrib.get("presetSubtype", "0") != "0":
        raise UnsupportedEffectError(
            source, slide_number, node_id,
            f"animation presetClass={preset_class!r} presetID={ctn.attrib.get('presetID')!r}",
        )
    node_type = ctn.attrib.get("nodeType")
    if node_type not in {"clickEffect", "withEffect"}:
        raise UnsupportedEffectError(source, slide_number, node_id, f"animation timing {node_type!r}")
    delay_ms, _ = _delay_of_ctn(ctn, source, slide_number, node_id)
    if delay_ms is None:
        raise UnsupportedEffectError(source, slide_number, node_id, "indefinite entrance delay")
    children = ctn.find(_q(P_NS, "childTnLst"))
    if children is None or [_local(child) for child in children] != ["set", "animEffect"]:
        found = [] if children is None else [_local(child) for child in children]
        raise UnsupportedEffectError(source, slide_number, node_id, f"animation behavior ({', '.join(found) or 'none'})")
    set_behavior, anim = list(children)

    set_ctn = set_behavior.find("./" + "/".join((_q(P_NS, "cBhvr"), _q(P_NS, "cTn"))))
    if set_ctn is None or set_ctn.attrib.get("dur") != "1":
        raise UnsupportedEffectError(source, slide_number, node_id, "visibility set duration")
    if set_ctn.find(_q(P_NS, "stCondLst")) is None:
        set_delay = 0
    else:
        set_delay, _ = _delay_of_ctn(set_ctn, source, slide_number, node_id)
    if set_delay != 0:
        raise UnsupportedEffectError(source, slide_number, node_id, "visibility set delay")
    set_shape, _ = _shape_target(set_behavior, source, slide_number, node_id)
    attr_names = [element.text for element in set_behavior.findall("./" + "/".join((_q(P_NS, "cBhvr"), _q(P_NS, "attrNameLst"), _q(P_NS, "attrName"))))]
    value = set_behavior.find("./" + "/".join((_q(P_NS, "to"), _q(P_NS, "strVal"))))
    if attr_names != ["style.visibility"] or value is None or value.attrib.get("val") != "visible":
        raise UnsupportedEffectError(source, slide_number, node_id, "visibility set other than style.visibility=visible")

    anim_shape, _ = _shape_target(anim, source, slide_number, node_id)
    anim_ctn = anim.find("./" + "/".join((_q(P_NS, "cBhvr"), _q(P_NS, "cTn"))))
    if anim.attrib.get("transition") != "in" or anim.attrib.get("filter") != "fade" or anim_ctn is None:
        raise UnsupportedEffectError(
            source, slide_number, node_id,
            f"animation filter transition={anim.attrib.get('transition')!r} filter={anim.attrib.get('filter')!r}",
        )
    try:
        duration_ms = int(anim_ctn.attrib["dur"])
    except (KeyError, ValueError) as exc:
        raise UnsupportedEffectError(source, slide_number, node_id, "non-numeric animation duration") from exc
    if duration_ms <= 0 or anim_shape != set_shape:
        raise UnsupportedEffectError(source, slide_number, node_id, "inconsistent animation target or duration")
    return EntranceEffect(
        shape_id=set_shape,
        delay_ms=delay_ms,
        duration_ms=duration_ms,
        effect="fade",
        node_type=node_type,
        node_id=node_id,
    )


def _parse_timing(slide_root: ET.Element, slide: SlideInfo, source: Path) -> tuple[ClickGroup, ...]:
    timing = slide_root.find(_q(P_NS, "timing"))
    if timing is None:
        return ()
    allowed = {
        "timing", "tnLst", "par", "cTn", "childTnLst", "stCondLst", "cond", "seq",
        "prevCondLst", "nextCondLst", "tgtEl", "sldTgt", "set", "cBhvr", "spTgt",
        "attrNameLst", "attrName", "to", "strVal", "animEffect", "bldLst", "bldP", "bldGraphic", "bldAsOne",
        "txEl", "pRg",  # validated below as an unsupported paragraph sub-target
    }
    known_ctns = list(timing.iter(_q(P_NS, "cTn")))
    for element in timing.iter():
        if _local(element) not in allowed:
            owners = [ctn for ctn in known_ctns if any(item is element for item in ctn.iter())]
            owner_ctn = next((ctn for ctn in reversed(owners) if "presetClass" in ctn.attrib), owners[-1] if owners else None)
            owner = "timing" if owner_ctn is None else owner_ctn.attrib.get("id", "timing")
            raise UnsupportedEffectError(source, slide.number, owner, f"animation behavior <{_local(element)}>")

    main = timing.find(".//" + _q(P_NS, "seq"))
    main_ctn = None if main is None else main.find(_q(P_NS, "cTn"))
    if main is None or main_ctn is None or main_ctn.attrib.get("nodeType") != "mainSeq":
        raise UnsupportedEffectError(source, slide.number, "timing", "timing without a main sequence")
    group_list = main_ctn.find(_q(P_NS, "childTnLst"))
    if group_list is None:
        raise UnsupportedEffectError(source, slide.number, main_ctn.attrib.get("id", "timing"), "main sequence without child list")

    groups: list[ClickGroup] = []
    seen_shapes: set[int] = set()
    for group_index, wrapper in enumerate(group_list, start=1):
        wrapper_ctn = wrapper.find(_q(P_NS, "cTn"))
        if wrapper_ctn is None or _local(wrapper) != "par":
            raise UnsupportedEffectError(source, slide.number, wrapper_ctn.attrib.get("id", "timing") if wrapper_ctn is not None else "timing", "click group wrapper")
        delay, _ = _delay_of_ctn(wrapper_ctn, source, slide.number, wrapper_ctn.attrib.get("id", "group"))
        if delay is not None:
            raise UnsupportedEffectError(source, slide.number, wrapper_ctn.attrib.get("id", "group"), "click group without an indefinite wait")
        effect_ctns = [ctn for ctn in wrapper.iter(_q(P_NS, "cTn")) if "presetClass" in ctn.attrib]
        if not effect_ctns:
            raise UnsupportedEffectError(source, slide.number, wrapper_ctn.attrib.get("id", "group"), "empty click group")
        effects: list[EntranceEffect] = []
        for ctn in effect_ctns:
            effect = _parse_effect(ctn, source, slide.number)
            if effect.shape_id in seen_shapes:
                raise UnsupportedEffectError(source, slide.number, effect.node_id, f"repeated entrance target shape {effect.shape_id}")
            seen_shapes.add(effect.shape_id)
            if effect.shape_id not in slide.shape_types:
                kind = "nested or missing" if effect.shape_id not in slide.shape_ids else "non-shape"
                raise UnsupportedEffectError(source, slide.number, effect.node_id, f"{kind} animation target spid={effect.shape_id}")
            effects.append(effect)
        click_nodes = [effect for effect in effects if effect.node_type == "clickEffect"]
        if len(click_nodes) != 1 or effects[0].node_type != "clickEffect":
            raise UnsupportedEffectError(source, slide.number, wrapper_ctn.attrib.get("id", "group"), "click group without one leading clickEffect")
        groups.append(ClickGroup(trigger="click", effects=tuple(effects)))
    return tuple(groups)


def _collect_fonts(slide_root: ET.Element) -> tuple[str, ...]:
    fonts: dict[str, None] = {}
    for element in slide_root.iter():
        if _local(element) in {"latin", "ea", "cs", "sym"}:
            typeface = element.attrib.get("typeface", "")
            if typeface and not typeface.startswith("+"):
                fonts.setdefault(typeface, None)
    return tuple(fonts)


def _validate_build_list(timing: ET.Element | None, source: Path, slide_number: int) -> None:
    if timing is None:
        return
    build_list = timing.find(_q(P_NS, "bldLst"))
    if build_list is None:
        return
    for entry in build_list:
        local = _local(entry)
        if local == "bldGraphic":
            children = [_local(child) for child in entry]
            if children != ["bldAsOne"]:
                raise UnsupportedEffectError(source, slide_number, entry.attrib.get("spid", "build"), "chart built as anything other than one whole graphic")
        elif local not in {"bldP", "bldOleChart"}:
            raise UnsupportedEffectError(source, slide_number, entry.attrib.get("spid", "build"), f"shape build <{local}>")


def parse_presentation(path: str | Path) -> PresentationInfo:
    path = Path(path)
    try:
        package = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as exc:
        raise CoursewareError(f"{path.name}: not a readable PPTX package") from exc
    with package:
        try:
            presentation = ET.fromstring(package.read("ppt/presentation.xml"))
        except (KeyError, ET.ParseError) as exc:
            raise CoursewareError(f"{path.name}: missing or invalid ppt/presentation.xml") from exc
        size = presentation.find(_q(P_NS, "sldSz"))
        if size is None:
            raise CoursewareError(f"{path.name}: missing slide size")
        width_emu, height_emu = _int_attr(size, "cx"), _int_attr(size, "cy")
        if width_emu <= 0 or height_emu <= 0:
            raise CoursewareError(f"{path.name}: invalid slide size")
        height = round(OUTPUT_WIDTH * height_emu / width_emu)
        relationships = _parse_relationships(package, "ppt/presentation.xml")
        slide_ids = presentation.findall("./" + "/".join((_q(P_NS, "sldIdLst"), _q(P_NS, "sldId"))))
        if not slide_ids:
            raise CoursewareError(f"{path.name}: presentation has no slides")
        slides: list[SlideInfo] = []
        for number, slide_id in enumerate(slide_ids, start=1):
            relationship_id = slide_id.attrib.get(_q(R_NS, "id"))
            if relationship_id not in relationships:
                raise CoursewareError(f"{path.name}: slide {number} has a dangling relationship")
            part = _resolve_part("ppt/presentation.xml", relationships[relationship_id])
            try:
                slide_root = ET.fromstring(package.read(part))
            except (KeyError, ET.ParseError) as exc:
                raise CoursewareError(f"{path.name}: slide {number} cannot be read from {part}") from exc
            tree = slide_root.find(".//" + _q(P_NS, "spTree"))
            if tree is None:
                raise CoursewareError(f"{path.name}: slide {number} has no shape tree")
            shape_types: dict[int, str] = {}
            all_shape_ids: set[int] = set()
            for element in tree.iter():
                if _local(element) in SHAPE_TAGS:
                    nv = element.find("./*/" + _q(P_NS, "cNvPr"))
                    if nv is not None and nv.attrib.get("id", "").isdigit():
                        all_shape_ids.add(int(nv.attrib["id"]))
            for child in tree:
                local = _local(child)
                if local not in SHAPE_TAGS:
                    continue
                nv = child.find("./*/" + _q(P_NS, "cNvPr"))
                if nv is None or not nv.attrib.get("id", "").isdigit():
                    raise CoursewareError(f"{path.name}: slide {number} has a shape without a numeric id")
                shape_types[int(nv.attrib["id"])] = local
            slide = SlideInfo(
                number=number,
                part=part,
                shape_ids=tuple(shape_types),
                shape_types=shape_types,
                fonts=_collect_fonts(slide_root),
                transition=_parse_transition(slide_root, path, number),
                groups=(),
            )
            groups = _parse_timing(slide_root, slide, path)
            _validate_build_list(slide_root.find(_q(P_NS, "timing")), path, number)
            slides.append(dataclasses.replace(slide, groups=groups))
    return PresentationInfo(path=path, width_emu=width_emu, height_emu=height_emu, width=OUTPUT_WIDTH, height=height, slides=tuple(slides))


def load_catalog(catalog_path: str | Path) -> tuple[CatalogDeck, ...]:
    catalog_path = Path(catalog_path).resolve()
    try:
        raw = json.loads(catalog_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CatalogError(f"cannot read catalog {catalog_path}: {exc}") from exc
    if not isinstance(raw, dict) or raw.get("schema") != 1 or not isinstance(raw.get("decks"), list) or not raw["decks"]:
        raise CatalogError("catalog must contain schema=1 and a non-empty decks list")
    decks: list[CatalogDeck] = []
    ids: set[str] = set()
    for index, entry in enumerate(raw["decks"], start=1):
        if not isinstance(entry, dict):
            raise CatalogError(f"catalog deck {index} is not an object")
        deck_id, title, source = entry.get("id"), entry.get("title"), entry.get("source")
        if not isinstance(deck_id, str) or not ID_RE.fullmatch(deck_id):
            raise CatalogError(f"catalog deck {index} has invalid stable ASCII id {deck_id!r}")
        if deck_id in ids:
            raise CatalogError(f"duplicate deck id {deck_id}")
        if not isinstance(title, str) or not title.strip():
            raise CatalogError(f"deck {deck_id} has an empty title")
        if not isinstance(source, str) or not source or Path(source).is_absolute() or ".." in Path(source).parts:
            raise CatalogError(f"deck {deck_id} source must be a relative path inside the catalog directory")
        ids.add(deck_id)
        path = (catalog_path.parent / source).resolve()
        if not path.is_file():
            raise CatalogError(f"deck {deck_id} source does not exist: {path}")
        decks.append(CatalogDeck(id=deck_id, title=title, source=source, path=path, sha256=sha256_file(path)))
    return tuple(decks)


def plan_render_tasks(slide: SlideInfo) -> tuple[RenderTask, ...]:
    animated = set(slide.animated_shape_ids)
    visible = set(slide.shape_ids) - animated
    tasks = [RenderTask(slide.number, "initial", frozenset(visible))]
    for group_index, group in enumerate(slide.groups):
        for delay in sorted({effect.delay_ms for effect in group.effects}):
            visible.update(effect.shape_id for effect in group.effects if effect.delay_ms == delay)
            tasks.append(RenderTask(slide.number, f"group-{group_index}-delay-{delay}", frozenset(visible)))
    return tuple(tasks)


def _state_key(group_index: int, delay_ms: int) -> str:
    return f"group-{group_index}-delay-{delay_ms}"


def clip_base_name(slide_number: int, group_index: int) -> str:
    return f"clips/slide-{slide_number:03d}-group-{group_index + 1:03d}"


def clip_duration_ms(group: ClickGroup) -> int:
    return max(effect.delay_ms + effect.duration_ms for effect in group.effects)


def _group_start_key(slide: SlideInfo, group_index: int) -> str:
    if group_index == 0:
        return "initial"
    previous = slide.groups[group_index - 1]
    return _state_key(group_index - 1, max(effect.delay_ms for effect in previous.effects))


def _group_end_key(group: ClickGroup, group_index: int) -> str:
    return _state_key(group_index, max(effect.delay_ms for effect in group.effects))


def group_delay_batches(group: ClickGroup) -> tuple[tuple[int, int], ...]:
    """Return ordered (delayMs, durationMs) fade batches; same-delay effects fade together."""
    by_delay: dict[int, set[int]] = collections.defaultdict(set)
    for effect in group.effects:
        by_delay[effect.delay_ms].add(effect.duration_ms)
    batches = []
    for delay in sorted(by_delay):
        durations = by_delay[delay]
        if len(durations) != 1:
            raise CoursewareError(f"unsupported video timing: effects with delayMs={delay} have different durations {sorted(durations)}")
        batches.append((delay, next(iter(durations))))
    return tuple(batches)


def build_manifest(deck: CatalogDeck, presentation: PresentationInfo, frame_paths: Mapping[tuple[int, str], str]) -> dict[str, object]:
    slides = []
    for slide in presentation.slides:
        groups = []
        for group_index, group in enumerate(slide.groups):
            ordered = sorted(enumerate(group.effects), key=lambda pair: (pair[1].delay_ms, pair[0]))
            segments = [
                {
                    "frame": frame_paths[(slide.number, _state_key(group_index, effect.delay_ms))],
                    "effect": effect.effect,
                    "delayMs": effect.delay_ms,
                    "durationMs": effect.duration_ms,
                }
                for _, effect in ordered
            ]
            base = clip_base_name(slide.number, group_index)
            clip = {
                "forward": base + "-forward.webm",
                "reverse": base + "-reverse.webm",
                "durationMs": clip_duration_ms(group),
                "startFrame": frame_paths[(slide.number, _group_start_key(slide, group_index))],
                "endFrame": frame_paths[(slide.number, _group_end_key(group, group_index))],
            }
            groups.append({"id": f"slide-{slide.number}-group-{group_index + 1}", "trigger": group.trigger, "segments": segments, "clip": clip})
        slides.append(
            {
                "id": f"slide-{slide.number}",
                "number": slide.number,
                "initialFrame": frame_paths[(slide.number, "initial")],
                "transition": dict(slide.transition),
                "groups": groups,
            }
        )
    return {
        "schema": 1,
        "id": deck.id,
        "title": deck.title,
        "source": {"name": deck.path.name, "sha256": deck.sha256},
        "width": presentation.width,
        "height": presentation.height,
        "slides": slides,
    }


def assign_frame_paths(tasks: Sequence[RenderTask], content_hashes: Mapping[tuple[int, str], str]) -> tuple[dict[tuple[int, str], str], dict[str, tuple[int, str]]]:
    """Content-address the raster outputs; identical pixels reuse one file."""
    seen: dict[str, str] = {}
    next_index: dict[int, int] = collections.defaultdict(int)
    paths: dict[tuple[int, str], str] = {}
    owners: dict[str, tuple[int, str]] = {}
    for task in tasks:
        key = (task.slide_number, task.key)
        digest = content_hashes[key]
        if digest not in seen:
            relative = f"frames/slide-{task.slide_number:03d}-{next_index[task.slide_number]:03d}.webp"
            next_index[task.slide_number] += 1
            seen[digest] = relative
            owners[relative] = key
        paths[key] = seen[digest]
    return paths, owners


_FONT_ALIASES = {
    "微软雅黑": "microsoft yahei",
    "等线": "dengxian",
    "宋体": "simsun",
    "黑体": "simhei",
    "微軟正黑體": "microsoft jhenghei",
}
_PREFERRED_REPLACEMENTS = {
    "noto sans cjk sc": ["Noto Sans SC", "Source Han Sans SC", "思源黑体", "Microsoft YaHei", "DengXian"],
}
_GENERIC_REPLACEMENTS = ["Noto Sans SC", "Microsoft YaHei", "DengXian", "Arial Unicode MS", "Arial"]


def installed_font_families() -> dict[str, str]:
    """Return case-folded family name -> display name from the OS font index."""
    found: dict[str, str] = {}
    if os.name == "nt":
        import winreg

        locations = [(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"), (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts")]
        for hive, key_name in locations:
            try:
                key = winreg.OpenKey(hive, key_name)
            except OSError:
                continue
            with key:
                for index in range(winreg.QueryInfoKey(key)[1]):
                    display, _filename, _kind = winreg.EnumValue(key, index)
                    base = re.sub(r"\s*\([^)]*\)\s*$", "", display)
                    for family in base.split(" & "):
                        family = family.strip()
                        if family:
                            found[family.casefold()] = family
        for alias, canonical in _FONT_ALIASES.items():
            if canonical in found:
                found[alias.casefold()] = alias
    else:
        fc_list = shutil.which("fc-list")
        if fc_list:
            result = subprocess.run([fc_list, "--format=%{family}\n"], capture_output=True, text=True, encoding="utf-8", errors="replace", check=False)
            for line in result.stdout.splitlines():
                for family in line.split(","):
                    family = family.strip()
                    if family:
                        found[family.casefold()] = family
    return found


def font_report(source_fonts: Iterable[str], installed: Mapping[str, str] | None = None) -> list[dict[str, str]]:
    available = installed_font_families() if installed is None else dict(installed)
    folded = {name.casefold(): display for name, display in available.items()}
    report: list[dict[str, str]] = []
    for name in source_fonts:
        key = name.casefold()
        if key in folded or (_FONT_ALIASES.get(name) in folded):
            report.append({"name": name, "status": "available"})
            continue
        replacement = None
        for candidate in _PREFERRED_REPLACEMENTS.get(key, _GENERIC_REPLACEMENTS) + _GENERIC_REPLACEMENTS:
            if candidate.casefold() in folded:
                replacement = folded[candidate.casefold()]
                break
        if replacement is None:
            raise ToolUnavailableError(f"no installed replacement font is available for source font {name!r}")
        report.append({"name": name, "status": "substituted", "replacement": replacement})
    return report


def build_catalog_document(decks: Sequence[CatalogDeck], presentations: Sequence[PresentationInfo], fonts: Sequence[list[dict[str, str]]]) -> dict[str, object]:
    entries = []
    for deck, presentation, font_info in zip(decks, presentations, fonts):
        entries.append(
            {
                "id": deck.id,
                "title": deck.title,
                "source": {"name": deck.path.name, "sha256": deck.sha256},
                "manifest": f"courseware/{deck.id}/manifest.js",
                "thumbnail": f"courseware/{deck.id}/thumbnail.webp",
                "slideCount": len(presentation.slides),
                "clickGroupCount": sum(len(slide.groups) for slide in presentation.slides),
                "fonts": font_info,
            }
        )
    return {"schema": 1, "decks": entries}


def _js_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


def catalog_javascript(catalog: Mapping[str, object]) -> str:
    return "EFDesktop.catalog = " + _js_json(catalog) + ";\n"


def manifest_javascript(manifest: Mapping[str, object]) -> str:
    deck_id = manifest["id"]
    return "EFDesktop.manifests = EFDesktop.manifests || {};\nEFDesktop.manifests[" + json.dumps(deck_id) + "] = " + _js_json(manifest) + ";\n"


def _clean_previous_output(output: Path) -> None:
    manifest_path = output / BUILD_MANIFEST_NAME
    if not manifest_path.is_file():
        return
    try:
        previous = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise CoursewareError(f"cannot parse previous output manifest {manifest_path}") from exc
    files = previous.get("files", []) if isinstance(previous, dict) else []
    for relative in files:
        if not isinstance(relative, str) or Path(relative).is_absolute() or ".." in Path(relative).parts:
            raise CoursewareError(f"unsafe path in previous output manifest: {relative!r}")
        target = output / relative
        if target.is_file() or target.is_symlink():
            target.unlink()
    directories: set[Path] = set()
    for relative in files:
        if isinstance(relative, str):
            parent = (output / relative).parent
            while parent != output and output in parent.parents:
                directories.add(parent)
                parent = parent.parent
    for directory in sorted(directories, key=lambda item: len(item.parts), reverse=True):
        try:
            directory.rmdir()
        except OSError:
            pass


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def _explicit_tool(explicit: str | Path | None, env_name: str, label: str) -> Path | None:
    override = explicit if explicit is not None else os.environ.get(env_name)
    if override is None or str(override) == "":
        return None
    candidate = Path(override)
    if not candidate.is_file():
        raise ToolUnavailableError(f"{label} tool does not exist: {candidate} (set via explicit flag or {env_name})")
    return candidate.resolve()


def _find_cwebp(repo_root: Path, explicit: str | Path | None = None) -> Path:
    override = _explicit_tool(explicit, "COURSEWARE_CWEBP", "cwebp")
    if override is not None:
        return override
    candidates: list[Path] = []
    on_path = shutil.which("cwebp")
    if on_path:
        candidates.append(Path(on_path))
    candidates.extend(sorted(repo_root.glob("build/tools/libwebp/*/bin/cwebp.exe")))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise ToolUnavailableError("lossless WebP encoder cwebp not found; pass --cwebp, set COURSEWARE_CWEBP, or provide cwebp on PATH")


def _find_ffmpeg(repo_root: Path, explicit: str | Path | None = None) -> Path:
    override = _explicit_tool(explicit, "COURSEWARE_FFMPEG", "FFmpeg")
    if override is not None:
        return override
    candidates: list[Path] = []
    for name in ("ffmpeg", "ffmpeg.exe"):
        located = shutil.which(name)
        if located:
            candidates.append(Path(located))
    candidates.extend(sorted(repo_root.glob("build/tools/ffmpeg/*/bin/ffmpeg.exe")))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise ToolUnavailableError("FFmpeg not found; pass --ffmpeg, set COURSEWARE_FFMPEG, or provide ffmpeg on PATH / build/tools/ffmpeg")


def _find_ffprobe(repo_root: Path, explicit: str | Path | None = None) -> Path:
    override = _explicit_tool(explicit, "COURSEWARE_FFPROBE", "FFprobe")
    if override is not None:
        return override
    candidates: list[Path] = []
    for name in ("ffprobe", "ffprobe.exe"):
        located = shutil.which(name)
        if located:
            candidates.append(Path(located))
    candidates.extend(sorted(repo_root.glob("build/tools/ffmpeg/*/bin/ffprobe.exe")))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise ToolUnavailableError("FFprobe not found; pass --ffprobe, set COURSEWARE_FFPROBE, or provide ffprobe on PATH / build/tools/ffmpeg")


def _soffice_console_path(path: Path) -> Path:
    if path.suffix.casefold() == ".exe":
        sibling = path.with_suffix(".com")
        if sibling.is_file():
            return sibling
    return path


def _find_soffice(repo_root: Path, explicit: str | Path | None = None) -> Path:
    override = _explicit_tool(explicit, "COURSEWARE_SOFFICE", "LibreOffice")
    if override is not None:
        return _soffice_console_path(override)
    candidates: list[Path] = []
    for name in ("soffice.com", "soffice"):
        located = shutil.which(name)
        if located:
            candidates.append(Path(located))
    portable = repo_root / "build" / "tools" / "libreoffice" / "program"
    candidates.extend((portable / "soffice.com", portable / "soffice.exe"))
    program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
    candidates.extend((program_files / "LibreOffice" / "program" / "soffice.com", program_files / "LibreOffice" / "program" / "soffice.exe"))
    for candidate in candidates:
        if candidate.is_file():
            return _soffice_console_path(candidate.resolve())
    raise ToolUnavailableError("LibreOffice headless renderer not found; pass --soffice, set COURSEWARE_SOFFICE, or provide soffice on PATH")


def _find_pdftocairo(repo_root: Path, explicit: str | Path | None = None) -> Path:
    override = _explicit_tool(explicit, "COURSEWARE_PDFTOCAIRO", "Poppler pdftocairo")
    if override is not None:
        return override
    candidates: list[Path] = []
    on_path = shutil.which("pdftocairo")
    if on_path:
        candidates.append(Path(on_path))
    candidates.extend(sorted(repo_root.glob("build/tools/poppler/*/Library/bin/pdftocairo.exe")))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise ToolUnavailableError("Poppler pdftocairo not found; pass --pdftocairo, set COURSEWARE_PDFTOCAIRO, or provide pdftocairo on PATH")


def choose_renderer(requested: str, libreoffice_ready: bool, powerpoint_ready: bool) -> str:
    if requested not in {"auto", "powerpoint", "libreoffice"}:
        raise ValueError(f"unknown renderer {requested!r}")
    if requested == "libreoffice":
        if not libreoffice_ready:
            raise ToolUnavailableError("libreoffice renderer requested but soffice or pdftocairo is unavailable")
        return "libreoffice"
    if requested == "powerpoint":
        if not powerpoint_ready:
            raise ToolUnavailableError("powerpoint renderer requested but Microsoft PowerPoint COM is unavailable")
        return "powerpoint"
    if libreoffice_ready:
        return "libreoffice"
    if powerpoint_ready:
        return "powerpoint"
    raise ToolUnavailableError("no slide renderer available: install LibreOffice and Poppler for the reproducible CI backend")


def _locate_powerpoint() -> tuple[str, str] | None:
    if os.name != "nt":
        return None
    powershell = shutil.which("powershell.exe") or shutil.which("powershell")
    candidates = [Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Microsoft Office" / "root" / "Office16" / "POWERPNT.EXE"]
    candidates.extend(Path(os.environ.get("ProgramFiles", r"C:\Program Files")).glob("Microsoft Office/Office*/POWERPNT.EXE"))
    installed = next((candidate for candidate in candidates if candidate.is_file()), None)
    if powershell and installed:
        return powershell, str(installed)
    return None


_POWERPOINT_SCRIPT = r'''$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath $args[0] -Raw -Encoding UTF8 | ConvertFrom-Json
$app = $null
$pres = $null
try {
  $app = New-Object -ComObject PowerPoint.Application
  Write-Output ("POWERPOINT_VERSION=" + $app.Version)
  $pres = $app.Presentations.Open([string]$config.source, -1, 0, 0)
  foreach ($task in $config.tasks) {
    $slide = $pres.Slides.Item([int]$task.slide)
    $animated = @($task.animated | ForEach-Object { [int]$_ })
    $show = @($task.show | ForEach-Object { [int]$_ })
    foreach ($shape in $slide.Shapes) {
      $id = [int]$shape.Id
      if ($animated -contains $id) {
        if ($show -contains $id) { $shape.Visible = -1 } else { $shape.Visible = 0 }
      }
    }
    $slide.Export([string]$task.output, 'PNG', [int]$config.width, [int]$config.height)
  }
  Write-Output ("EXPORTED=" + @($config.tasks).Count)
} catch {
  Write-Output ("COM_ERROR=" + $_.Exception.Message)
  exit 1
} finally {
  if ($pres -ne $null) { try { $pres.Close() } catch {} }
  if ($app -ne $null) { try { $app.Quit() } catch {} }
}
'''


def _ps_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _stage_presentation(source: Path, destination: Path, replacements: Mapping[str, str]) -> None:
    if not replacements:
        shutil.copyfile(source, destination)
        return
    encoded = {name.encode("utf-8"): replacement.encode("utf-8") for name, replacement in replacements.items()}
    with zipfile.ZipFile(source) as incoming, zipfile.ZipFile(destination, "w") as outgoing:
        for info in incoming.infolist():
            data = incoming.read(info.filename)
            if info.filename.endswith(".xml"):
                for old, new in encoded.items():
                    data = data.replace(old, new)
            outgoing.writestr(info, data)


def _png_size(path: Path) -> tuple[int, int]:
    with path.open("rb") as stream:
        header = stream.read(24)
    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        raise RenderError(f"renderer did not produce a valid PNG: {path}")
    return struct.unpack(">II", header[16:24])


def _webp_lossless_size(path: Path) -> tuple[int, int]:
    data = path.read_bytes()
    if len(data) < 25 or data[:4] != b"RIFF" or data[8:12] != b"WEBP" or data[12:16] != b"VP8L" or data[20] != 0x2F:
        raise RenderError(f"not a simple lossless VP8L WebP stream: {path}")
    if struct.unpack("<I", data[4:8])[0] + 8 != len(data):
        raise RenderError(f"truncated WebP RIFF container: {path}")
    bits = int.from_bytes(data[21:25], "little")
    return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1


def _run_powerpoint(toolchain: tuple[str, str], staged: Path, presentation: PresentationInfo, tasks: Sequence[RenderTask], work: Path, prefix: str, work_files: set[Path]) -> tuple[dict[tuple[int, str], Path], str]:
    powershell, executable = toolchain
    outputs: dict[tuple[int, str], Path] = {}
    control_tasks = []
    for task in tasks:
        image = work / f"{prefix}-{task.slide_number:03d}-{task.key}.png"
        work_files.add(image)
        outputs[(task.slide_number, task.key)] = image
        slide = presentation.slides[task.slide_number - 1]
        control_tasks.append({"slide": task.slide_number, "output": str(image.resolve()), "animated": sorted(slide.animated_shape_ids), "show": sorted(set(slide.animated_shape_ids) & task.visible_shape_ids)})
    script = work / f"{prefix}-render.ps1"
    config = work / f"{prefix}-render.json"
    work_files.update({script, config})
    script.write_text(_POWERPOINT_SCRIPT, encoding="utf-8-sig")
    config.write_text(json.dumps({"source": str(staged.resolve()), "width": presentation.width, "height": presentation.height, "tasks": control_tasks}, ensure_ascii=False), encoding="utf-8")
    command = [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script.resolve()), str(config.resolve())]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=240, check=False, errors="replace")
    except subprocess.TimeoutExpired as exc:
        raise RenderError("Microsoft PowerPoint COM export timed out after 240 seconds") from exc
    if result.returncode != 0 or f"EXPORTED={len(tasks)}" not in result.stdout:
        detail = (result.stdout + "\n" + result.stderr).strip()
        raise RenderError(f"Microsoft PowerPoint COM export failed ({executable}): {detail[:1200]}")
    for key, image in outputs.items():
        if not image.is_file():
            raise RenderError(f"PowerPoint COM reported success but did not export {image.name}")
        if _png_size(image) != (presentation.width, presentation.height):
            raise RenderError(f"{image.name}: unexpected PNG dimensions {_png_size(image)}")
    version_match = re.search(r"POWERPOINT_VERSION=([^\r\n]+)", result.stdout)
    return outputs, version_match.group(1).strip() if version_match else "unknown"


def _encoder_version(cwebp: Path) -> str:
    result = subprocess.run([str(cwebp), "-version"], capture_output=True, text=True, check=False, errors="replace")
    first = result.stdout.strip().splitlines()
    version = first[0].strip() if first else "unknown"
    extra = [line.strip() for line in first[1:] if line.strip()]
    return version + (f" ({'; '.join(extra)})" if extra else "")


def _encode(cwebp: Path, source: Path, destination: Path) -> bytes:
    command = [str(cwebp), "-quiet", "-lossless", "-z", "9", "-metadata", "none", "-mt", str(source), "-o", str(destination)]
    result = subprocess.run(command, capture_output=True, text=True, check=False, errors="replace")
    if result.returncode != 0 or not destination.is_file():
        raise RenderError(f"cwebp failed for {source.name}: {(result.stderr or result.stdout).strip()[:600]}")
    data = destination.read_bytes()
    width, height = _webp_lossless_size(destination)
    if width <= 0 or height <= 0:
        raise RenderError(f"cwebp produced invalid dimensions for {source.name}")
    return data


def _soffice_version(soffice: Path) -> str:
    result = subprocess.run([str(soffice), "--version"], capture_output=True, text=True, check=False, errors="replace", timeout=30)
    output = (result.stdout + "\n" + result.stderr).strip()
    match = re.search(r"LibreOffice\s+([^\r\n]+)", output)
    if result.returncode != 0 or not match:
        raise RenderError(f"LibreOffice version probe failed for {soffice}: {output[:500]}")
    return match.group(1).strip()


def _pdftocairo_version(pdftocairo: Path) -> str:
    result = subprocess.run([str(pdftocairo), "-v"], capture_output=True, text=True, check=False, errors="replace", timeout=30)
    output = (result.stdout + "\n" + result.stderr).strip()
    match = re.search(r"pdftocairo version\s+([^\r\n]+)", output)
    if not match:
        raise RenderError(f"Poppler version probe failed for {pdftocairo}: {output[:500]}")
    return match.group(1).strip()


def _register_xml_namespaces(data: bytes) -> None:
    for _event, (prefix, uri) in ET.iterparse(io.BytesIO(data), events=("start-ns",)):
        if prefix:
            ET.register_namespace(prefix, uri)


def write_visible_state(source: str | Path, destination: str | Path, slide_part: str, hidden_shape_ids: Iterable[int]) -> None:
    """Copy a PPTX for static export, omitting only not-yet-entered absolute shapes."""
    hidden = {int(shape_id) for shape_id in hidden_shape_ids}
    if not hidden:
        shutil.copyfile(source, destination)
        return
    with zipfile.ZipFile(source) as incoming, zipfile.ZipFile(destination, "w") as outgoing:
        found_part = False
        for info in incoming.infolist():
            data = incoming.read(info.filename)
            if info.filename == slide_part:
                found_part = True
                _register_xml_namespaces(data)
                root = ET.fromstring(data)
                tree = root.find(".//" + _q(P_NS, "spTree"))
                if tree is None:
                    raise CoursewareError(f"{Path(source).name}: {slide_part} has no shape tree")
                removed: set[int] = set()
                for child in list(tree):
                    if _local(child) not in SHAPE_TAGS:
                        continue
                    non_visual = child.find("./*/" + _q(P_NS, "cNvPr"))
                    if non_visual is None or not non_visual.attrib.get("id", "").isdigit():
                        continue
                    shape_id = int(non_visual.attrib["id"])
                    if shape_id in hidden:
                        tree.remove(child)
                        removed.add(shape_id)
                if removed != hidden:
                    missing = ", ".join(str(shape_id) for shape_id in sorted(hidden - removed))
                    raise RenderError(f"{Path(source).name}: {slide_part} cannot hide animated shapes {missing}")
                for timing in list(root.findall(_q(P_NS, "timing"))):
                    root.remove(timing)
                data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
            outgoing.writestr(info, data)
        if not found_part:
            raise CoursewareError(f"{Path(source).name}: slide part {slide_part} is missing")


def _soffice_command(soffice: Path, profile_dir: Path, out_dir: Path, inputs: Sequence[Path]) -> list[str]:
    return [
        str(soffice), "--headless", "--nologo", "--nodefault", "--nofirststartwizard", "--norestore",
        "-env:UserInstallation=" + profile_dir.resolve().as_uri(),
        "--convert-to", "pdf:impress_pdf_Export", "--outdir", str(out_dir.resolve()),
        *[str(path.resolve()) for path in inputs],
    ]


def _pdftocairo_command(pdftocairo: Path, pdf: Path, page: int, output_prefix: Path, width: int = OUTPUT_WIDTH, height: int = 1080) -> list[str]:
    return [str(pdftocairo), "-png", "-scale-to-x", str(width), "-scale-to-y", str(height), "-f", str(page), "-l", str(page), "-singlefile", str(pdf.resolve()), str(output_prefix.resolve())]


def _track_tree(root: Path, work_files: set[Path]) -> None:
    if not root.exists():
        return
    for current, directories, files in os.walk(root, topdown=False, followlinks=False):
        for name in files:
            work_files.add(Path(current) / name)
        for name in directories:
            work_files.add(Path(current) / name)
    work_files.add(root)


def _run_libreoffice(soffice: Path, pdftocairo: Path, staged: Path, presentation: PresentationInfo, tasks: Sequence[RenderTask], work: Path, prefix: str, work_files: set[Path]) -> dict[tuple[int, str], Path]:
    profile = work / "lo-profile"
    derivatives: list[tuple[RenderTask, Path, Path, Path]] = []
    for index, task in enumerate(tasks):
        slide = presentation.slides[task.slide_number - 1]
        hidden = set(slide.animated_shape_ids) - set(task.visible_shape_ids)
        stem = f"{prefix}-state-{index:03d}"
        pptx = work / (stem + ".pptx")
        pdf = work / (stem + ".pdf")
        raster_prefix = work / f"{prefix}-raster-{index:03d}"
        png = Path(str(raster_prefix) + ".png")
        work_files.update({pptx, pdf, png})
        write_visible_state(staged, pptx, slide.part, hidden)
        derivatives.append((task, pptx, pdf, png))
    command = _soffice_command(soffice, profile, work, [item[1] for item in derivatives])
    try:
        try:
            converted = subprocess.run(command, capture_output=True, text=True, timeout=600, check=False, errors="replace")
        except subprocess.TimeoutExpired as exc:
            raise RenderError("LibreOffice headless PDF export timed out after 600 seconds") from exc
        if converted.returncode != 0:
            detail = (converted.stdout + "\n" + converted.stderr).strip()
            raise RenderError(f"LibreOffice headless export failed (exit {converted.returncode}): {detail[:1200]}")
        missing_pdf = [item[2].name for item in derivatives if not item[2].is_file()]
        if missing_pdf:
            detail = (converted.stdout + "\n" + converted.stderr).strip()
            raise RenderError(f"LibreOffice did not produce PDFs {', '.join(missing_pdf[:6])}: {detail[:800]}")
        outputs: dict[tuple[int, str], Path] = {}
        for task, _pptx, pdf, png in derivatives:
            raster = subprocess.run(_pdftocairo_command(pdftocairo, pdf, task.slide_number, Path(str(png)[:-4]), presentation.width, presentation.height), capture_output=True, text=True, timeout=60, check=False, errors="replace")
            if raster.returncode != 0 or not png.is_file():
                detail = (raster.stdout + "\n" + raster.stderr).strip()
                raise RenderError(f"Poppler pdftocairo failed for {pdf.name} page {task.slide_number}: {detail[:800]}")
            actual = _png_size(png)
            if actual != (presentation.width, presentation.height):
                raise RenderError(f"LibreOffice/Poppler produced {actual[0]}x{actual[1]} instead of {presentation.width}x{presentation.height} for {png.name}")
            outputs[(task.slide_number, task.key)] = png
        return outputs
    finally:
        _track_tree(profile, work_files)


VIDEO_FPS = 30
VIDEO_GOP = 6
VIDEO_COLOR_ARGS = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]


def clip_frame_count(duration_ms: int, fps: int = VIDEO_FPS) -> int:
    return max(1, int(duration_ms * fps / 1000 + 0.5))


def clip_alpha(duration_ms: int, frame_index: int, frame_count: int, delay_ms: int, effect_duration_ms: int) -> float:
    if frame_count <= 1:
        return 1.0
    logical_ms = frame_index * duration_ms / (frame_count - 1)
    return max(0.0, min(1.0, (logical_ms - delay_ms) / effect_duration_ms))


def _ffmpeg_fade_frames(duration_ms: int, delay_ms: int, effect_duration_ms: int, fps: int = VIDEO_FPS) -> tuple[int, int, int]:
    frames = clip_frame_count(duration_ms, fps)
    start = int(delay_ms * (frames - 1) / duration_ms + 0.5)
    end = int((delay_ms + effect_duration_ms) * (frames - 1) / duration_ms + 0.5)
    return frames, start, max(1, end - start)


def _tool_version_line(tool: Path) -> str:
    result = subprocess.run([str(tool), "-version"], capture_output=True, text=True, check=False, errors="replace", timeout=30)
    lines = [line.strip() for line in (result.stdout + "\n" + result.stderr).splitlines() if line.strip()]
    if result.returncode != 0 or not lines:
        raise RenderError(f"version probe failed for {tool}: {(result.stdout + result.stderr)[:500]}")
    return lines[0]


def _ffmpeg_sprite_command(ffmpeg: Path, before: Path, after: Path, output: Path) -> list[str]:
    condition = "if(gt(max(r(X,Y),max(g(X,Y),b(X,Y))),0),255,0)"
    graph = (
        "[0:v]format=rgb24[a];[1:v]format=rgb24[b];"
        "[a][b]blend=all_expr='if(eq(A,B),0,255)':shortest=1,format=gbrp,"
        f"geq=r='{condition}':g='{condition}':b='{condition}',format=gray[mask];"
        "[1:v]format=rgba[color];[color][mask]alphamerge[out]"
    )
    return [
        str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y", "-i", str(before.resolve()), "-i", str(after.resolve()),
        "-filter_complex", graph, "-map", "[out]", "-frames:v", "1", "-update", "1", "-pix_fmt", "rgba", str(output.resolve()),
    ]


def _vp9_output_args(frames: int, fps: int, output: Path) -> list[str]:
    return [
        "-frames:v", str(frames), "-an", "-c:v", "libvpx-vp9", "-lossless", "1", "-b:v", "0",
        "-row-mt", "1", "-deadline", "good", "-cpu-used", "2", "-g", str(VIDEO_GOP), "-r", str(fps),
        "-pix_fmt", "yuv420p", *VIDEO_COLOR_ARGS, str(output.resolve()),
    ]


def _ffmpeg_overlay_forward_command(ffmpeg: Path, base_frame: Path, sprite: Path, output: Path, duration_ms: int, delay_ms: int = 0, effect_duration_ms: int | None = None, fps: int = VIDEO_FPS) -> list[str]:
    effect_duration_ms = duration_ms - delay_ms if effect_duration_ms is None else effect_duration_ms
    frames, start_frame, fade_frames = _ffmpeg_fade_frames(duration_ms, delay_ms, effect_duration_ms, fps)
    graph = (
        "[0:v]format=rgb24[base];"
        f"[1:v]format=rgba,fade=t=in:start_frame={start_frame}:nb_frames={fade_frames}:alpha=1[fg];"
        "[base][fg]overlay=format=rgb:shortest=1,scale=out_color_matrix=bt709:out_range=tv,"
        "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p[out]"
    )
    return [
        str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y",
        "-loop", "1", "-framerate", str(fps), "-i", str(base_frame.resolve()),
        "-loop", "1", "-framerate", str(fps), "-i", str(sprite.resolve()),
        "-filter_complex", graph, "-map", "[out]", *_vp9_output_args(frames, fps, output),
    ]


def _ffmpeg_raw_forward_command(ffmpeg: Path, output: Path, frame_count: int, width: int, height: int, fps: int = VIDEO_FPS) -> list[str]:
    return [
        str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-video_size", f"{width}x{height}", "-framerate", str(fps), "-i", "pipe:0",
        "-vf", "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p", *_vp9_output_args(frame_count, fps, output),
    ]


def _ffmpeg_reverse_command(ffmpeg: Path, forward: Path, reverse: Path, frame_count: int, fps: int = VIDEO_FPS) -> list[str]:
    return [
        str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y", "-i", str(forward.resolve()),
        "-filter_complex", "[0:v]reverse,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,format=yuv420p[out]", "-map", "[out]", *_vp9_output_args(frame_count, fps, reverse),
    ]


def _run_tool_command(command: Sequence[str], label: str, timeout: int = 180) -> str:
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout, check=False, errors="replace")
    except subprocess.TimeoutExpired as exc:
        raise RenderError(f"{label} timed out after {timeout} seconds") from exc
    if result.returncode != 0:
        raise RenderError(f"{label} failed (exit {result.returncode}): {(result.stderr or result.stdout).strip()[:1200]}")
    return result.stdout


def _delta_layer(before: bytes, after: bytes) -> tuple[array, array, array, array]:
    if len(before) != len(after) or len(before) % 3:
        raise RenderError("checkpoint RGB buffers have incompatible sizes")
    offsets = array("I")
    red = array("h")
    green = array("h")
    blue = array("h")
    add_offset, add_red, add_green, add_blue = offsets.append, red.append, green.append, blue.append
    for offset in range(0, len(before), 3):
        dr = after[offset] - before[offset]
        dg = after[offset + 1] - before[offset + 1]
        db = after[offset + 2] - before[offset + 2]
        if dr or dg or db:
            add_offset(offset)
            add_red(dr)
            add_green(dg)
            add_blue(db)
    return offsets, red, green, blue


def _compose_additive_frame(states: Sequence[bytes], layers: Sequence[tuple[array, array, array, array]], alphas: Sequence[float]) -> bytes:
    """F(t) = completed checkpoint + sum(alpha_i * (S_i - S_(i-1))) per RGB channel."""
    layer_count = len(layers)
    if len(states) != layer_count + 1 or len(alphas) != layer_count:
        raise RenderError("additive compositor schedule mismatch")
    completed = 0
    while completed < layer_count and alphas[completed] >= 1.0:
        completed += 1
    if any(alpha >= 1.0 for alpha in alphas[completed:]):
        completed = 0
    frame = bytearray(states[completed])
    for layer_index in range(completed, layer_count):
        alpha = max(0.0, min(1.0, alphas[layer_index]))
        if alpha <= 0.0:
            continue
        offsets, red, green, blue = layers[layer_index]
        if alpha >= 1.0:
            for index in range(len(offsets)):
                offset = offsets[index]
                value = frame[offset] + red[index]
                frame[offset] = 0 if value < 0 else 255 if value > 255 else value
                value = frame[offset + 1] + green[index]
                frame[offset + 1] = 0 if value < 0 else 255 if value > 255 else value
                value = frame[offset + 2] + blue[index]
                frame[offset + 2] = 0 if value < 0 else 255 if value > 255 else value
        else:
            lookup_red = [round(alpha * value) for value in range(-255, 256)]
            lookup_green = lookup_red
            lookup_blue = lookup_red
            for index in range(len(offsets)):
                offset = offsets[index]
                value = frame[offset] + lookup_red[red[index] + 255]
                frame[offset] = 0 if value < 0 else 255 if value > 255 else value
                value = frame[offset + 1] + lookup_green[green[index] + 255]
                frame[offset + 1] = 0 if value < 0 else 255 if value > 255 else value
                value = frame[offset + 2] + lookup_blue[blue[index] + 255]
                frame[offset + 2] = 0 if value < 0 else 255 if value > 255 else value
    return bytes(frame)


def _decode_rgb_frame(ffmpeg: Path, path: Path, width: int, height: int) -> bytes:
    command = [str(ffmpeg), "-v", "error", "-i", str(path.resolve()), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    result = subprocess.run(command, capture_output=True, timeout=60, check=False)
    if result.returncode != 0 or len(result.stdout) != width * height * 3:
        raise RenderError(f"cannot decode checkpoint {path}: {result.stderr.decode('utf-8', 'replace')[:500]}")
    return result.stdout


def _encode_additive_forward(ffmpeg: Path, output: Path, states: Sequence[bytes], layers: Sequence[tuple[array, array, array, array]], grouped: Sequence[tuple[int, int]], duration_ms: int, width: int, height: int, fps: int = VIDEO_FPS) -> int:
    frames = clip_frame_count(duration_ms, fps)
    command = _ffmpeg_raw_forward_command(ffmpeg, output, frames, width, height, fps)
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
    assert process.stdin is not None and process.stderr is not None
    try:
        for frame_index in range(frames):
            alphas = [clip_alpha(duration_ms, frame_index, frames, delay, effect_duration) for delay, effect_duration in grouped]
            process.stdin.write(_compose_additive_frame(states, layers, alphas))
        process.stdin.close()
        stderr = process.stderr.read()
        return_code = process.wait(timeout=240)
    except Exception:
        process.kill()
        process.wait(timeout=10)
        raise
    if return_code != 0:
        raise RenderError(f"FFmpeg VP9 encoding failed for {output.name}: {stderr.decode('utf-8', 'replace').strip()[:1200]}")
    return frames


def _probe_video(ffprobe: Path, path: Path, frames: int, width: int, height: int, fps: int = VIDEO_FPS) -> dict[str, object]:
    command = [
        str(ffprobe), "-v", "error", "-count_frames", "-show_entries",
        "stream=codec_type,codec_name,profile,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames,color_space,color_primaries,color_transfer,color_range:format=duration,size,bit_rate",
        "-of", "json", str(path.resolve()),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False, errors="replace", timeout=120)
    if result.returncode != 0:
        raise RenderError(f"ffprobe failed for {path.name}: {result.stderr.strip()[:800]}")
    payload = json.loads(result.stdout)
    streams = payload.get("streams", [])
    if len(streams) != 1 or streams[0].get("codec_type") != "video":
        raise RenderError(f"{path.name}: expected exactly one video stream and no audio, got {streams}")
    stream = streams[0]
    fmt = payload.get("format", {})
    expected_rate = f"{fps}/1"
    expected_frames = frames
    expected_native_ms = frames * 1000 / fps
    duration_ms = float(fmt["duration"]) * 1000
    checks = [
        (stream.get("codec_name") == "vp9", f"codec {stream.get('codec_name')}"),
        (stream.get("width") == width and stream.get("height") == height, f"size {stream.get('width')}x{stream.get('height')}"),
        (stream.get("pix_fmt") == "yuv420p", f"pixel format {stream.get('pix_fmt')}"),
        (stream.get("r_frame_rate") == expected_rate and stream.get("avg_frame_rate") == expected_rate, f"rates {stream.get('r_frame_rate')}/{stream.get('avg_frame_rate')}"),
        (int(stream.get("nb_read_frames", -1)) == expected_frames, f"frame count {stream.get('nb_read_frames')} != {expected_frames}"),
        (abs(duration_ms - expected_native_ms) < 2.0, f"duration {duration_ms:.3f}ms != {expected_native_ms:.3f}ms"),
        (stream.get("color_space") == "bt709" and stream.get("color_primaries") == "bt709" and stream.get("color_transfer") == "bt709", f"color tags {stream.get('color_space')}/{stream.get('color_primaries')}/{stream.get('color_transfer')}"),
        (path.stat().st_size == int(fmt["size"]), "container size mismatch"),
    ]
    failed = [message for ok, message in checks if not ok]
    if failed:
        raise RenderError(f"{path.name}: invalid VP9 clip: {'; '.join(failed)}")
    return {
        "codec": stream["codec_name"], "profile": stream.get("profile"), "pixelFormat": stream["pix_fmt"], "width": stream["width"], "height": stream["height"],
        "rFrameRate": stream["r_frame_rate"], "avgFrameRate": stream["avg_frame_rate"], "frames": expected_frames, "durationMs": round(duration_ms, 3),
        "bytes": path.stat().st_size, "colorSpace": stream.get("color_space"), "colorRange": stream.get("color_range"),
    }


def _decoded_frame_hashes(ffmpeg: Path, path: Path) -> list[str]:
    result = subprocess.run([str(ffmpeg), "-v", "error", "-i", str(path.resolve()), "-map", "0:v:0", "-f", "framemd5", "-"], capture_output=True, text=True, check=False, errors="replace", timeout=120)
    if result.returncode != 0:
        raise RenderError(f"cannot decode {path.name} for reverse audit: {result.stderr.strip()[:800]}")
    return [line.rsplit(",", 1)[-1].strip() for line in result.stdout.splitlines() if line and not line.startswith("#")]


def generate_deck_clips(ffmpeg: Path, ffprobe: Path, deck_id: str, deck_dir: Path, presentation: PresentationInfo, frame_paths: Mapping[tuple[int, str], str], work: Path, work_files: set[Path], only_groups: set[tuple[int, int]] | None = None) -> list[dict[str, object]]:
    records: list[dict[str, object]] = []
    for slide in presentation.slides:
        for group_index, group in enumerate(slide.groups):
            if only_groups is not None and (slide.number, group_index) not in only_groups:
                continue
            batches = group_delay_batches(group)
            if not batches:
                raise RenderError(f"{deck_id} {slide.id}-group-{group_index + 1}: a click group without fade batches")
            duration_ms = clip_duration_ms(group)
            frames = clip_frame_count(duration_ms)
            base_name = clip_base_name(slide.number, group_index)
            forward_rel, reverse_rel = base_name + "-forward.webm", base_name + "-reverse.webm"
            forward_path, reverse_path = deck_dir / forward_rel, deck_dir / reverse_rel
            forward_path.parent.mkdir(parents=True, exist_ok=True)
            checkpoint_rels = [frame_paths[(slide.number, _group_start_key(slide, group_index))]]
            checkpoint_rels.extend(frame_paths[(slide.number, _state_key(group_index, delay))] for delay, _duration in batches)
            checkpoints = [deck_dir / relative for relative in checkpoint_rels]
            if len(batches) == 1:
                delay_ms, effect_duration_ms = batches[0]
                sprite = work / f"{deck_id}-sprite-{slide.number:03d}-{group_index + 1:03d}.png"
                work_files.add(sprite)
                _run_tool_command(_ffmpeg_sprite_command(ffmpeg, checkpoints[0], checkpoints[1], sprite), f"FFmpeg sprite extraction for {base_name}")
                command = _ffmpeg_overlay_forward_command(ffmpeg, checkpoints[0], sprite, forward_path, duration_ms, delay_ms, effect_duration_ms)
                method = "ffmpeg-changed-region-rgba-overlay-fade"
                _run_tool_command(command, f"FFmpeg forward clip encoding for {base_name}", timeout=240)
            else:
                rgb_states = [_decode_rgb_frame(ffmpeg, path, presentation.width, presentation.height) for path in checkpoints]
                layers = [_delta_layer(rgb_states[index - 1], rgb_states[index]) for index in range(1, len(rgb_states))]
                _encode_additive_forward(ffmpeg, forward_path, rgb_states, layers, batches, duration_ms, presentation.width, presentation.height)
                method = "per-pixel-additive-delta-temporal-compositing"
            _run_tool_command(_ffmpeg_reverse_command(ffmpeg, forward_path, reverse_path, frames), f"FFmpeg reverse clip encoding for {base_name}", timeout=240)
            forward_probe = _probe_video(ffprobe, forward_path, frames, presentation.width, presentation.height)
            reverse_probe = _probe_video(ffprobe, reverse_path, frames, presentation.width, presentation.height)
            forward_hashes = _decoded_frame_hashes(ffmpeg, forward_path)
            reverse_hashes = _decoded_frame_hashes(ffmpeg, reverse_path)
            if len(forward_hashes) != frames or reverse_hashes != forward_hashes[::-1]:
                raise RenderError(f"{base_name}: reverse clip is not the exact per-frame reversal of forward")
            records.append(
                {
                    "id": f"slide-{slide.number}-group-{group_index + 1}",
                    "forward": forward_rel,
                    "reverse": reverse_rel,
                    "durationMs": duration_ms,
                    "frameCount": frames,
                    "nativeDurationMs": round(frames * 1000 / VIDEO_FPS, 3),
                    "batches": [{"delayMs": delay, "durationMs": effect_duration} for delay, effect_duration in batches],
                    "composition": method,
                    "reverseMatchesForwardReversed": True,
                    "forwardProbe": forward_probe,
                    "reverseProbe": reverse_probe,
                }
            )
    return records


def build(
    catalog_path: Path,
    output: Path,
    repo_root: Path,
    renderer: str = "auto",
    soffice: str | Path | None = None,
    pdftocairo: str | Path | None = None,
    cwebp: str | Path | None = None,
    ffmpeg: str | Path | None = None,
    ffprobe: str | Path | None = None,
) -> dict[str, object]:
    decks = load_catalog(catalog_path)
    presentations = [parse_presentation(deck.path) for deck in decks]
    fonts = [font_report(presentation.fonts) for presentation in presentations]
    cwebp_tool = _find_cwebp(repo_root, cwebp)
    ffmpeg_tool = _find_ffmpeg(repo_root, ffmpeg)
    ffprobe_tool = _find_ffprobe(repo_root, ffprobe)
    ffmpeg_version = _tool_version_line(ffmpeg_tool)
    ffprobe_version = _tool_version_line(ffprobe_tool)
    requested = renderer or os.environ.get("COURSEWARE_RENDERER", "auto")
    if requested not in {"auto", "powerpoint", "libreoffice"}:
        raise ToolUnavailableError(f"unknown renderer {requested!r}; expected auto, powerpoint, or libreoffice")
    soffice_tool: Path | None = None
    cairo_tool: Path | None = None
    libreoffice_error: ToolUnavailableError | None = None
    if requested in {"auto", "libreoffice"}:
        try:
            soffice_tool = _find_soffice(repo_root, soffice)
            cairo_tool = _find_pdftocairo(repo_root, pdftocairo)
        except ToolUnavailableError as exc:
            if requested == "libreoffice":
                raise
            libreoffice_error = exc
    powerpoint = _locate_powerpoint() if requested in {"auto", "powerpoint"} else None
    try:
        backend = choose_renderer(requested, libreoffice_error is None and soffice_tool is not None and cairo_tool is not None, powerpoint is not None)
    except ToolUnavailableError as exc:
        if libreoffice_error is not None:
            raise ToolUnavailableError(f"{exc}; LibreOffice probe: {libreoffice_error}") from exc
        raise
    encoder_version = _encoder_version(cwebp_tool)
    if backend == "libreoffice":
        assert soffice_tool is not None and cairo_tool is not None
        soffice_version = _soffice_version(soffice_tool)
        cairo_version = _pdftocairo_version(cairo_tool)
        renderer_record: dict[str, object] = {
            "id": "libreoffice",
            "name": "LibreOffice Impress headless PDF + Poppler pdftocairo",
            "version": soffice_version,
            "width": OUTPUT_WIDTH,
            "pillowOrPipUsed": False,
            "soffice": {"path": soffice_tool.relative_to(repo_root).as_posix() if soffice_tool.is_relative_to(repo_root) else str(soffice_tool), "version": soffice_version},
            "poppler": {"name": "pdftocairo", "path": cairo_tool.relative_to(repo_root).as_posix() if cairo_tool.is_relative_to(repo_root) else str(cairo_tool), "version": cairo_version},
        }
    else:
        assert powerpoint is not None
        renderer_record = {"id": "powerpoint", "name": "Microsoft PowerPoint COM", "version": "unknown", "width": OUTPUT_WIDTH, "pillowOrPipUsed": False}
    output.mkdir(parents=True, exist_ok=True)
    _clean_previous_output(output)
    work = output / f"_courseware_work_{os.getpid()}"
    work.mkdir(parents=False, exist_ok=False)
    work_files: set[Path] = set()
    generated: list[str] = []
    try:
        work_files.update({work})
        deck_reports: list[dict[str, object]] = []
        all_clip_records: list[dict[str, object]] = []
        powerpoint_version = "unknown"
        catalog_document = build_catalog_document(decks, presentations, fonts)
        for deck, presentation, font_info in zip(decks, presentations, fonts):
            tasks: list[RenderTask] = []
            for slide in presentation.slides:
                tasks.extend(plan_render_tasks(slide))
            replacements = {item["name"]: item["replacement"] for item in font_info if item["status"] == "substituted"}
            staged = work / f"{deck.id}-render-source.pptx"
            work_files.add(staged)
            _stage_presentation(deck.path, staged, replacements)
            if backend == "libreoffice":
                assert soffice_tool is not None and cairo_tool is not None
                pngs = _run_libreoffice(soffice_tool, cairo_tool, staged, presentation, tasks, work, deck.id, work_files)
            else:
                assert powerpoint is not None
                pngs, powerpoint_version = _run_powerpoint(powerpoint, staged, presentation, tasks, work, deck.id, work_files)
            hashes: dict[tuple[int, str], str] = {}
            encoded: dict[tuple[int, str], bytes] = {}
            for task in tasks:
                key = (task.slide_number, task.key)
                candidate = work / f"{deck.id}-{task.slide_number:03d}-{task.key}.webp"
                work_files.add(candidate)
                data = _encode(cwebp_tool, pngs[key], candidate)
                encoded[key] = data
                hashes[key] = hashlib.sha256(data).hexdigest()
            frame_paths, owners = assign_frame_paths(tasks, hashes)
            deck_dir = output / deck.id
            frame_bytes = 0
            for relative, owner in owners.items():
                target = deck_dir / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(encoded[owner])
                generated.append(f"{deck.id}/{relative}")
                frame_bytes += len(encoded[owner])
            manifest = build_manifest(deck, presentation, frame_paths)
            slide_one_tasks = [task for task in tasks if task.slide_number == 1]
            thumbnail_source = deck_dir / frame_paths[(1, slide_one_tasks[-1].key)]
            thumbnail = deck_dir / "thumbnail.webp"
            thumbnail.write_bytes(thumbnail_source.read_bytes())
            generated.append(f"{deck.id}/thumbnail.webp")
            manifest_path = deck_dir / "manifest.js"
            _write_text(manifest_path, manifest_javascript(manifest))
            generated.append(f"{deck.id}/manifest.js")
            clip_records = generate_deck_clips(ffmpeg_tool, ffprobe_tool, deck.id, deck_dir, presentation, frame_paths, work, work_files)
            all_clip_records.extend(clip_records)
            for clip in clip_records:
                generated.append(f"{deck.id}/{clip['forward']}")
                generated.append(f"{deck.id}/{clip['reverse']}")
            clip_bytes = sum(int(clip[key]["bytes"]) for clip in clip_records for key in ("forwardProbe", "reverseProbe"))
            effect_count = sum(len(group.effects) for slide in presentation.slides for group in slide.groups)
            deck_reports.append(
                {
                    "id": deck.id,
                    "title": deck.title,
                    "source": {"name": deck.path.name, "sha256": deck.sha256, "bytes": deck.path.stat().st_size},
                    "slideCount": len(presentation.slides),
                    "clickGroupCount": sum(len(slide.groups) for slide in presentation.slides),
                    "effectCount": effect_count,
                    "width": presentation.width,
                    "height": presentation.height,
                    "fonts": font_info,
                    "renderedStates": len(tasks),
                    "frameCount": len(owners),
                    "frameBytes": frame_bytes,
                    "thumbnailBytes": thumbnail.stat().st_size,
                    "manifestBytes": manifest_path.stat().st_size,
                    "clipCount": len(clip_records) * 2,
                    "clipForwardFrames": sum(int(clip["frameCount"]) for clip in clip_records),
                    "clipBytes": clip_bytes,
                    "deckBytes": frame_bytes + thumbnail.stat().st_size + manifest_path.stat().st_size + clip_bytes,
                    "clips": clip_records,
                    "frames": [
                        {"path": f"{deck.id}/{relative}", "bytes": (deck_dir / relative).stat().st_size}
                        for relative in owners
                    ],
                }
            )
        _write_text(output / "catalog.js", catalog_javascript(catalog_document))
        generated.append("catalog.js")
        catalog_bytes = (output / "catalog.js").stat().st_size
        manifest_bytes = sum(int(deck["manifestBytes"]) for deck in deck_reports)
        clip_bytes = sum(int(deck["clipBytes"]) for deck in deck_reports)
        forward_frames = sum(int(deck["clipForwardFrames"]) for deck in deck_reports)
        report = {
            "schema": 1,
            "renderer": dict(renderer_record, version=powerpoint_version) if backend == "powerpoint" else renderer_record,
            "encoder": {"name": "cwebp", "path": cwebp_tool.relative_to(repo_root).as_posix() if cwebp_tool.is_relative_to(repo_root) else str(cwebp_tool), "version": encoder_version, "lossless": True, "method": 0, "effort": 9, "chunk": "VP8L"},
            "video": {
                "ffmpeg": {"path": ffmpeg_tool.relative_to(repo_root).as_posix() if ffmpeg_tool.is_relative_to(repo_root) else str(ffmpeg_tool), "version": ffmpeg_version},
                "ffprobe": {"path": ffprobe_tool.relative_to(repo_root).as_posix() if ffprobe_tool.is_relative_to(repo_root) else str(ffprobe_tool), "version": ffprobe_version},
                "container": "webm", "codec": "vp9", "encoder": "libvpx-vp9", "profile": "Profile 0", "pixelFormat": "yuv420p", "width": OUTPUT_WIDTH, "height": 1080,
                "frameRate": "30/1", "fps": VIDEO_FPS, "lossless": True, "bitRate": 0, "gop": VIDEO_GOP, "audio": False,
                "colorSpace": "bt709", "colorPrimaries": "bt709", "colorTransfer": "bt709", "colorRange": "tv",
                "composition": {"singleDelayBatch": "FFmpeg per-pixel checkpoint-difference RGBA sprite with native fade alpha and overlay", "multipleDelayBatches": "per-pixel additive checkpoint-delta interpolation with independent delay/duration alpha and FFmpeg libvpx-vp9 encoding"},
                "reverse": "FFmpeg reverse filter re-encode; decoded frame hashes verified equal to reversed forward hashes",
                "timing": "logical durationMs is preserved in manifest; N=round_half_up(durationMs*30/1000) CFR frames sample alpha at t=k*durationMs/(N-1) on [0,durationMs], so native duty N/30 differs by at most half a frame and WebM timestamps round to milliseconds",
                "forwardClips": len(all_clip_records), "reverseClips": len(all_clip_records), "forwardFrames": forward_frames, "reverseFrames": forward_frames, "totalBytes": clip_bytes,
            },
            "totals": {
                "decks": len(decks),
                "slides": sum(len(p.slides) for p in presentations),
                "clickGroups": sum(len(slide.groups) for presentation in presentations for slide in presentation.slides),
                "effects": sum(len(group.effects) for presentation in presentations for slide in presentation.slides for group in slide.groups),
                "uniqueFrames": sum(int(d["frameCount"]) for d in deck_reports),
                "frameBytes": sum(int(d["frameBytes"]) for d in deck_reports),
                "thumbnailBytes": sum(int(d["thumbnailBytes"]) for d in deck_reports),
                "manifestBytes": manifest_bytes,
                "catalogBytes": catalog_bytes,
                "clipFiles": len(all_clip_records) * 2,
                "clipForwardFrames": forward_frames,
                "clipReverseFrames": forward_frames,
                "clipBytes": clip_bytes,
                "totalBytes": sum(int(d["deckBytes"]) for d in deck_reports) + catalog_bytes,
            },
            "decks": deck_reports,
            "limitations": [
                "Only whole-shape entrance fades with style.visibility=visible and page fade transitions are accepted; other effects fail explicitly.",
                "Static frames capture visibility checkpoints only; temporal opacity lives in the VP9 clips. Single-batch groups use native RGBA fade. Multi-batch groups use independent per-pixel checkpoint-delta interpolation for every delay/duration; overlapping nested layers follow the additive checkpoint-delta model rather than re-rasterising source shape opacity.",
                "Clip durationMs is the exact logical max(delayMs+durationMs). CFR30 frame count is nearest-frame quantisation, so native N/30 duration differs by at most half a frame; reverse has the same frames in exact reverse order.",
                "Charts are rasterised as whole objects by the selected renderer; workbook recalculation is not performed.",
            ],
        }
        _write_text(output / REPORT_NAME, json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        generated.append(REPORT_NAME)
        generated.append(BUILD_MANIFEST_NAME)
        _write_text(output / BUILD_MANIFEST_NAME, json.dumps({"schema": 1, "files": generated}, ensure_ascii=False, indent=2) + "\n")
        return report
    finally:
        for path in sorted(work_files, key=lambda item: len(item.parts), reverse=True):
            try:
                if path.is_file() or path.is_symlink():
                    path.unlink()
                elif path.is_dir():
                    path.rmdir()
            except OSError:
                pass


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build offline keyframes and JS manifests from the courseware catalog.")
    parser.add_argument("--catalog", type=Path, default=Path("courseware/catalog.json"))
    parser.add_argument("--output", type=Path, default=Path("build/courseware"))
    parser.add_argument("--renderer", choices=("auto", "powerpoint", "libreoffice"), default=None, help="slide backend; default auto (env COURSEWARE_RENDERER), which prefers LibreOffice for CI reproducibility")
    parser.add_argument("--soffice", type=Path, default=None, help="LibreOffice soffice executable or installation stub (env COURSEWARE_SOFFICE); .exe resolves to sibling console .com")
    parser.add_argument("--pdftocairo", type=Path, default=None, help="Poppler pdftocairo executable (env COURSEWARE_PDFTOCAIRO)")
    parser.add_argument("--cwebp", type=Path, default=None, help="external libwebp encoder cwebp executable (env COURSEWARE_CWEBP)")
    parser.add_argument("--ffmpeg", type=Path, default=None, help="external FFmpeg executable for VP9 clips (env COURSEWARE_FFMPEG; default PATH or build/tools/ffmpeg)")
    parser.add_argument("--ffprobe", type=Path, default=None, help="external FFprobe executable for clip validation (env COURSEWARE_FFPROBE; default PATH or build/tools/ffmpeg)")
    arguments = parser.parse_args(argv)
    repo_root = Path(__file__).resolve().parents[1]
    requested = arguments.renderer or os.environ.get("COURSEWARE_RENDERER", "auto")
    if requested not in {"auto", "powerpoint", "libreoffice"}:
        parser.error(f"invalid COURSEWARE_RENDERER {requested!r}")
    try:
        report = build(arguments.catalog, arguments.output, repo_root, requested, arguments.soffice, arguments.pdftocairo, arguments.cwebp, arguments.ffmpeg, arguments.ffprobe)
    except CoursewareError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    totals = report["totals"]
    renderer = report["renderer"]
    print(f"Built {totals['decks']} decks, {totals['slides']} slides, {totals['clickGroups']} click groups, {totals['effects']} effects")
    print(f"Renderer: {renderer['name']} {renderer['version']} at width {renderer['width']} [backend={renderer['id']}]")
    if renderer["id"] == "libreoffice":
        print(f"LibreOffice: {renderer['soffice']['path']} ({renderer['soffice']['version']})")
        print(f"Poppler: {renderer['poppler']['path']} ({renderer['poppler']['version']})")
    print(f"Encoder: {report['encoder']['version']} (lossless VP8L) [{report['encoder']['path']}]")
    video = report["video"]
    print(f"Video: FFmpeg {video['ffmpeg']['version']} / {video['codec']} {video['profile']} {video['pixelFormat']} {video['frameRate']} lossless={video['lossless']} gop={video['gop']} bt709 [{video['ffmpeg']['path']}]")
    print(f"Clips: {video['forwardClips']} forward + {video['reverseClips']} reverse ({video['forwardFrames']} forward frames + {video['reverseFrames']} reverse frames), {video['totalBytes']} bytes")
    for deck in report["decks"]:
        font_text = ", ".join(f"{f['name']} [{f['status']}" + (f" -> {f['replacement']}" if f.get("replacement") else "") + "]" for f in deck["fonts"])
        print(f"{deck['id']}: {deck['width']}x{deck['height']}, {deck['slideCount']} slides, {deck['clickGroupCount']} click groups, {deck['effectCount']} effects, {deck['frameCount']} unique frames ({deck['frameBytes']} bytes), thumbnail {deck['thumbnailBytes']} bytes, clips {deck['clipCount']} ({deck['clipBytes']} bytes); fonts: {font_text}")
    print(f"Total: {totals['uniqueFrames']} unique frames, {totals['frameBytes']} frame bytes, {totals['thumbnailBytes']} thumbnail bytes, {totals['clipFiles']} clips ({totals['clipBytes']} bytes)")
    print(f"Deliverable assets: {totals['totalBytes']} bytes including clips, catalog/manifests ({totals['catalogBytes']} + {totals['manifestBytes']})")
    print(f"Report: {arguments.output / REPORT_NAME}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
