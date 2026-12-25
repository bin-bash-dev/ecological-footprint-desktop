from __future__ import annotations

import json
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.courseware_build import (  # noqa: E402
    CatalogDeck,
    ToolUnavailableError,
    UnsupportedEffectError,
    _compose_additive_frame,
    _delta_layer,
    _ffmpeg_fade_frames,
    _ffmpeg_overlay_forward_command,
    _ffmpeg_raw_forward_command,
    _ffmpeg_reverse_command,
    _ffmpeg_sprite_command,
    _find_cwebp,
    _find_ffmpeg,
    _find_ffprobe,
    _find_pdftocairo,
    _find_soffice,
    _pdftocairo_command,
    _soffice_command,
    _soffice_console_path,
    assign_frame_paths,
    build_catalog_document,
    build_manifest,
    catalog_javascript,
    choose_renderer,
    clip_alpha,
    clip_duration_ms,
    clip_frame_count,
    font_report,
    group_delay_batches,
    load_catalog,
    manifest_javascript,
    parse_presentation,
    plan_render_tasks,
    sha256_file,
    write_visible_state,
)


P = "http://schemas.openxmlformats.org/presentationml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS = f'xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}"'


def shape_xml(shape_id: int, text: str = "", font: str = "", chart: bool = False) -> str:
    if chart:
        return f'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="{shape_id}" name="Chart {shape_id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/></p:graphicFrame>'
    run = f'<a:r><a:rPr><a:latin typeface="{font}"/><a:ea typeface="{font}"/></a:rPr><a:t>{text}</a:t></a:r>' if text else ""
    return f'<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="Shape {shape_id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p>{run}</a:p></p:txBody></p:sp>'


def effect_xml(shape_id: int, node_id: int, *, delay: int = 0, duration: int = 450, node_type: str = "withEffect", preset_class: str = "entr", preset_id: str = "10", filter_name: str = "fade", extra_behavior: str = "", paragraph_target: bool = False) -> str:
    target = f'<p:spTgt spid="{shape_id}">{paragraph_target and "<p:txEl><p:pRg st=\"0\" end=\"0\"/></p:txEl>" or ""}</p:spTgt>'
    behavior = extra_behavior or f'<p:animEffect transition="in" filter="{filter_name}"><p:cBhvr><p:cTn id="{node_id + 2}" dur="{duration}"/><p:tgtEl>{target}</p:tgtEl></p:cBhvr></p:animEffect>'
    return (
        f'<p:par><p:cTn id="{node_id}" presetID="{preset_id}" presetClass="{preset_class}" presetSubtype="0" fill="hold" nodeType="{node_type}">'
        f'<p:stCondLst><p:cond delay="{delay}"/></p:stCondLst><p:childTnLst>'
        f'<p:set><p:cBhvr><p:cTn id="{node_id + 1}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl>{target}</p:tgtEl>'
        f'<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>'
        f'{behavior}</p:childTnLst></p:cTn></p:par>'
    )


def timing_xml(groups: list[list[str]], build_list: str = "") -> str:
    rendered_groups = []
    for groups_index, effects in enumerate(groups):
        wrapper_id = 3 + groups_index * 100
        rendered_groups.append(f'<p:par><p:cTn id="{wrapper_id}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>{"".join(effects)}</p:childTnLst></p:cTn></p:par>')
    return (
        '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>'
        '<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>'
        + "".join(rendered_groups)
        + '</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>'
        '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>'
        '</p:childTnLst></p:cTn></p:par></p:tnLst>'
        + build_list
        + '</p:timing>'
    )


def make_pptx(path: Path, slides: list[tuple[str, str]]) -> None:
    presentation_ids = "".join(f'<p:sldId id="{255 + index}" r:id="rId{index}"/>' for index in range(1, len(slides) + 1))
    presentation = f'<p:presentation {NS}><p:sldIdLst>{presentation_ids}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/></p:presentation>'
    rels = "".join(f'<Relationship Id="rId{index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{index}.xml"/>' for index in range(1, len(slides) + 1))
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("ppt/presentation.xml", presentation)
        archive.writestr("ppt/_rels/presentation.xml.rels", f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rels}</Relationships>')
        for index, (content, relationships) in enumerate(slides, start=1):
            archive.writestr(f"ppt/slides/slide{index}.xml", content)
            archive.writestr(f"ppt/slides/_rels/slide{index}.xml.rels", f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{relationships}</Relationships>')


def slide_xml(shapes: list[str], transition: str, timing: str = "") -> str:
    return f'<p:sld {NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{"".join(shapes)}</p:spTree></p:cSld>{transition}{timing}</p:sld>'


class CoursewareBuildTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temp_dir = Path(tempfile.mkdtemp(prefix="ef-courseware-tests-"))
        fade = '<p:transition spd="med"><p:fade/></p:transition>'
        shapes = [shape_xml(2, "静态页眉", font="Test CJK"), shape_xml(5), shape_xml(6, chart=True), shape_xml(7, "同步显示", font="Test CJK"), shape_xml(8, "第二次点击", font="Test CJK"), shape_xml(9, "延迟显示", font="Test CJK")]
        group_one = [effect_xml(5, 5, node_type="clickEffect", duration=450), effect_xml(6, 8, delay=0, duration=450), effect_xml(7, 11, delay=0, duration=450)]
        group_two = [effect_xml(8, 14, node_type="clickEffect", duration=450), effect_xml(9, 17, delay=120, duration=300)]
        builds = '<p:bldLst><p:bldGraphic spid="6" grpId="0"><p:bldAsOne/></p:bldGraphic></p:bldLst>'
        cls.fixture = cls.temp_dir / "fixture.pptx"
        make_pptx(cls.fixture, [(slide_xml(shapes, fade, timing_xml([group_one, group_two], builds)), ""), (slide_xml([shape_xml(2, "无动画页", font="Test CJK"), shape_xml(3)], "<p:transition><p:fade/></p:transition>"), "")])

        bad_exit = cls.temp_dir / "exit.pptx"
        make_pptx(bad_exit, [(slide_xml([shape_xml(5)], fade, timing_xml([[effect_xml(5, 5, node_type="clickEffect", preset_class="exit")]])), "")])
        cls.bad_exit = bad_exit
        bad_filter = cls.temp_dir / "wipe.pptx"
        make_pptx(bad_filter, [(slide_xml([shape_xml(5)], fade, timing_xml([[effect_xml(5, 5, node_type="clickEffect", filter_name="wipe")]])), "")])
        cls.bad_filter = bad_filter
        bad_paragraph = cls.temp_dir / "paragraph.pptx"
        make_pptx(bad_paragraph, [(slide_xml([shape_xml(5, "不能拆段")], fade, timing_xml([[effect_xml(5, 5, node_type="clickEffect", paragraph_target=True)]])), "")])
        cls.bad_paragraph = bad_paragraph
        bad_motion = cls.temp_dir / "motion.pptx"
        motion = '<p:animMotion origin="layout" path="M 0 0 L 0.1 0"><p:cBhvr><p:cTn id="7" dur="450"/><p:tgtEl><p:spTgt spid="5"/></p:tgtEl></p:cBhvr></p:animMotion>'
        make_pptx(bad_motion, [(slide_xml([shape_xml(5)], fade, timing_xml([[effect_xml(5, 5, node_type="clickEffect", extra_behavior=motion)]])), "")])
        cls.bad_motion = bad_motion

    @classmethod
    def tearDownClass(cls) -> None:
        for child in cls.temp_dir.iterdir():
            if child.is_file():
                child.unlink()
        cls.temp_dir.rmdir()

    def test_click_with_delays_durations_and_transition(self) -> None:
        presentation = parse_presentation(self.fixture)
        self.assertEqual((presentation.width, presentation.height), (1920, 1080))
        self.assertEqual(len(presentation.slides), 2)
        first = presentation.slides[0]
        self.assertEqual(first.transition, {"effect": "fade", "durationMs": 500})
        self.assertEqual(presentation.fonts, ("Test CJK",))
        self.assertEqual([group.trigger for group in first.groups], ["click", "click"])
        self.assertEqual([[effect.shape_id for effect in group.effects] for group in first.groups], [[5, 6, 7], [8, 9]])
        self.assertEqual([[effect.node_type for effect in group.effects] for group in first.groups], [["clickEffect", "withEffect", "withEffect"], ["clickEffect", "withEffect"]])
        self.assertEqual([[effect.delay_ms for effect in group.effects] for group in first.groups], [[0, 0, 0], [0, 120]])
        self.assertEqual([[effect.duration_ms for effect in group.effects] for group in first.groups], [[450, 450, 450], [450, 300]])
        self.assertTrue(all(effect.effect == "fade" for group in first.groups for effect in group.effects))
        self.assertEqual(first.shape_types[6], "graphicFrame")
        self.assertEqual(first.animated_shape_ids, frozenset({5, 6, 7, 8, 9}))

    def test_initial_hidden_cumulative_visibility_and_delay_batches(self) -> None:
        presentation = parse_presentation(self.fixture)
        tasks = plan_render_tasks(presentation.slides[0])
        self.assertEqual([task.key for task in tasks], ["initial", "group-0-delay-0", "group-1-delay-0", "group-1-delay-120"])
        self.assertEqual([set(task.visible_shape_ids) for task in tasks], [{2}, {2, 5, 6, 7}, {2, 5, 6, 7, 8}, {2, 5, 6, 7, 8, 9}])
        self.assertNotIn(5, tasks[0].visible_shape_ids)
        self.assertNotIn(6, tasks[0].visible_shape_ids)
        self.assertNotIn(8, tasks[1].visible_shape_ids)
        self.assertEqual(len(tasks), 4)
        self.assertEqual(sum(len(group.effects) for group in presentation.slides[0].groups), 5)

    def test_static_page_has_no_groups_and_one_state(self) -> None:
        presentation = parse_presentation(self.fixture)
        slide = presentation.slides[1]
        self.assertEqual(slide.groups, ())
        self.assertEqual(slide.transition, {"effect": "fade", "durationMs": 500})
        tasks = plan_render_tasks(slide)
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0].key, "initial")
        self.assertEqual(set(tasks[0].visible_shape_ids), {2, 3})

    def test_manifest_schema_segment_order_and_sha(self) -> None:
        presentation = parse_presentation(self.fixture)
        deck = CatalogDeck(id="fixture", title="测试课件", source="fixture.pptx", path=self.fixture, sha256=sha256_file(self.fixture))
        tasks = [task for slide in presentation.slides for task in plan_render_tasks(slide)]
        hashes = {(task.slide_number, task.key): f"hash-{task.slide_number}-{task.key}" for task in tasks}
        paths, owners = assign_frame_paths(tasks, hashes)
        self.assertEqual(len(owners), 5)
        manifest = build_manifest(deck, presentation, paths)
        self.assertEqual(list(manifest), ["schema", "id", "title", "source", "width", "height", "slides"])
        self.assertEqual(manifest["schema"], 1)
        self.assertEqual(manifest["id"], "fixture")
        self.assertEqual(manifest["title"], "测试课件")
        self.assertEqual(manifest["source"], {"name": "fixture.pptx", "sha256": deck.sha256})
        self.assertEqual(len(manifest["source"]["sha256"]), 64)
        self.assertEqual((manifest["width"], manifest["height"]), (1920, 1080))
        first, second = manifest["slides"]
        self.assertEqual(first["id"], "slide-1")
        self.assertEqual(first["initialFrame"], "frames/slide-001-000.webp")
        self.assertEqual(first["transition"], {"effect": "fade", "durationMs": 500})
        self.assertEqual([group["id"] for group in first["groups"]], ["slide-1-group-1", "slide-1-group-2"])
        self.assertTrue(all(group["trigger"] == "click" for group in first["groups"]))
        segments_one, segments_two = first["groups"][0]["segments"], first["groups"][1]["segments"]
        self.assertEqual([(segment["effect"], segment["delayMs"], segment["durationMs"]) for segment in segments_one], [("fade", 0, 450)] * 3)
        self.assertEqual([segment["frame"] for segment in segments_one], ["frames/slide-001-001.webp"] * 3)
        self.assertEqual([(segment["delayMs"], segment["durationMs"]) for segment in segments_two], [(0, 450), (120, 300)])
        self.assertEqual([segment["frame"] for segment in segments_two], ["frames/slide-001-002.webp", "frames/slide-001-003.webp"])
        clip_one, clip_two = first["groups"][0]["clip"], first["groups"][1]["clip"]
        self.assertEqual(list(clip_one), ["forward", "reverse", "durationMs", "startFrame", "endFrame"])
        self.assertEqual(clip_one, {"forward": "clips/slide-001-group-001-forward.webm", "reverse": "clips/slide-001-group-001-reverse.webm", "durationMs": 450, "startFrame": "frames/slide-001-000.webp", "endFrame": "frames/slide-001-001.webp"})
        self.assertEqual(clip_two, {"forward": "clips/slide-001-group-002-forward.webm", "reverse": "clips/slide-001-group-002-reverse.webm", "durationMs": 450, "startFrame": "frames/slide-001-001.webp", "endFrame": "frames/slide-001-003.webp"})
        self.assertEqual(second["groups"], [])
        self.assertEqual(second["initialFrame"], "frames/slide-002-000.webp")
        json.dumps(manifest, ensure_ascii=False)

    def test_identical_encoded_content_reuses_frame_file(self) -> None:
        presentation = parse_presentation(self.fixture)
        tasks = plan_render_tasks(presentation.slides[0])
        hashes = {
            (1, "initial"): "initial-pixels",
            (1, "group-0-delay-0"): "same-pixels",
            (1, "group-1-delay-0"): "same-pixels",
            (1, "group-1-delay-120"): "final-pixels",
        }
        paths, owners = assign_frame_paths(tasks, hashes)
        self.assertEqual(paths[(1, "group-0-delay-0")], paths[(1, "group-1-delay-0")])
        self.assertEqual(list(owners), ["frames/slide-001-000.webp", "frames/slide-001-001.webp", "frames/slide-001-002.webp"])
        self.assertEqual(len(owners), 3)
        self.assertNotIn("frames/slide-001-003.webp", owners)

    def test_catalog_hashes_fonts_and_js_globals(self) -> None:
        catalog_path = self.temp_dir / "catalog.json"
        catalog_path.write_text(json.dumps({"schema": 1, "decks": [{"id": "fixture", "title": "测试课件", "source": "fixture.pptx"}]}, ensure_ascii=False), encoding="utf-8")
        decks = load_catalog(catalog_path)
        self.assertEqual(len(decks), 1)
        self.assertEqual(decks[0].sha256, sha256_file(self.fixture))
        presentation = parse_presentation(self.fixture)
        installed = {"noto sans sc": "Noto Sans SC", "microsoft yahei": "Microsoft YaHei"}
        sources = ("Noto Sans CJK SC", "微软雅黑")
        self.assertEqual(font_report(sources, installed), [{"name": "Noto Sans CJK SC", "status": "substituted", "replacement": "Noto Sans SC"}, {"name": "微软雅黑", "status": "available"}])
        catalog = build_catalog_document(decks, [presentation], [font_report(sources, installed)])
        deck = catalog["decks"][0]
        self.assertEqual(catalog["schema"], 1)
        self.assertEqual(deck["manifest"], "courseware/fixture/manifest.js")
        self.assertEqual(deck["thumbnail"], "courseware/fixture/thumbnail.webp")
        self.assertEqual(deck["slideCount"], 2)
        self.assertEqual(deck["clickGroupCount"], 2)
        self.assertEqual(deck["source"]["sha256"], sha256_file(self.fixture))
        text = catalog_javascript(catalog)
        self.assertTrue(text.startswith("EFDesktop.catalog = "))
        self.assertEqual(json.loads(text[len("EFDesktop.catalog = "):].rstrip().rstrip(";"))["schema"], 1)
        tasks = [task for slide in presentation.slides for task in plan_render_tasks(slide)]
        paths, _ = assign_frame_paths(tasks, {(task.slide_number, task.key): f"{task.slide_number}-{task.key}" for task in tasks})
        manifest = build_manifest(decks[0], presentation, paths)
        script = manifest_javascript(manifest)
        self.assertTrue(script.startswith("EFDesktop.manifests = EFDesktop.manifests || {};\nEFDesktop.manifests[\"fixture\"] = "))
        payload = script.split("] = ", 1)[1].rstrip().rstrip(";")
        self.assertEqual(json.loads(payload)["id"], "fixture")

    def test_renderer_selection_prefers_libreoffice_and_honours_explicit_choice(self) -> None:
        self.assertEqual(choose_renderer("auto", True, True), "libreoffice")
        self.assertEqual(choose_renderer("auto", True, False), "libreoffice")
        self.assertEqual(choose_renderer("auto", False, True), "powerpoint")
        self.assertEqual(choose_renderer("libreoffice", True, True), "libreoffice")
        self.assertEqual(choose_renderer("powerpoint", True, True), "powerpoint")
        with self.assertRaises(ToolUnavailableError):
            choose_renderer("auto", False, False)
        with self.assertRaises(ToolUnavailableError):
            choose_renderer("libreoffice", False, True)
        with self.assertRaises(ToolUnavailableError):
            choose_renderer("powerpoint", True, False)
        with self.assertRaises(ValueError):
            choose_renderer("unknown", True, True)

    def test_soffice_command_is_headless_impress_pdf_export_with_isolated_profile(self) -> None:
        soffice = Path(r"C:\portable-tools\libreoffice\program\soffice.com")
        profile = self.temp_dir / "lo-profile"
        out_dir = self.temp_dir / "pdf-out"
        inputs = [self.temp_dir / "state-000.pptx", self.temp_dir / "state-001.pptx"]
        command = _soffice_command(soffice, profile, out_dir, inputs)
        self.assertEqual(command[0], str(soffice))
        self.assertIn("--headless", command)
        self.assertIn("--nologo", command)
        self.assertIn("--nodefault", command)
        self.assertIn("--nofirststartwizard", command)
        self.assertIn("--norestore", command)
        self.assertIn("-env:UserInstallation=" + profile.resolve().as_uri(), command)
        self.assertEqual(command[command.index("--convert-to") + 1], "pdf:impress_pdf_Export")
        self.assertEqual(command[command.index("--outdir") + 1], str(out_dir.resolve()))
        self.assertEqual(command[-2:], [str(item.resolve()) for item in inputs])
        self.assertNotIn("--invisible", command)

    def test_pdftocairo_command_uses_png_contract_size_page_and_singlefile(self) -> None:
        cairo = Path(r"C:\portable-tools\poppler\pdftocairo.exe")
        pdf = self.temp_dir / "state.pdf"
        prefix = self.temp_dir / "raster"
        command = _pdftocairo_command(cairo, pdf, 3, prefix, 1920, 1080)
        self.assertEqual(command[:8], [str(cairo), "-png", "-scale-to-x", "1920", "-scale-to-y", "1080", "-f", "3"])
        self.assertEqual(command[8:11], ["-l", "3", "-singlefile"])
        self.assertEqual(command[11:], [str(pdf.resolve()), str(prefix.resolve())])
        self.assertNotIn("-r", command)

    def test_soffice_exe_path_resolves_to_console_com_when_present(self) -> None:
        exe = self.temp_dir / "stub-soffice.exe"
        com = self.temp_dir / "stub-soffice.com"
        exe.write_bytes(b"")
        self.assertEqual(_soffice_console_path(exe), exe)
        com.write_bytes(b"")
        self.assertEqual(_soffice_console_path(exe), com)

    def test_explicit_tool_overrides_are_used_by_locators(self) -> None:
        cwebp = self.temp_dir / "my-cwebp.exe"
        soffice = self.temp_dir / "my-soffice.exe"
        cairo = self.temp_dir / "my-pdftocairo.exe"
        for tool in (cwebp, soffice, cairo):
            tool.write_bytes(b"")
        self.assertEqual(_find_cwebp(ROOT, cwebp), cwebp.resolve())
        self.assertEqual(_find_soffice(ROOT, soffice), soffice.resolve())
        self.assertEqual(_find_pdftocairo(ROOT, cairo), cairo.resolve())
        with self.assertRaises(ToolUnavailableError):
            _find_cwebp(ROOT, self.temp_dir / "missing.exe")

    def test_visible_state_derivative_removes_only_hidden_absolute_shapes_and_timing(self) -> None:
        presentation = parse_presentation(self.fixture)
        slide = presentation.slides[0]
        tasks = plan_render_tasks(slide)
        destination = self.temp_dir / "initial-state.pptx"
        hidden = set(slide.animated_shape_ids) - set(tasks[0].visible_shape_ids)
        write_visible_state(self.fixture, destination, slide.part, hidden)
        with zipfile.ZipFile(self.fixture) as original, zipfile.ZipFile(destination) as derived:
            self.assertEqual(set(original.namelist()), set(derived.namelist()))
            self.assertEqual(original.read("ppt/slides/slide2.xml"), derived.read("ppt/slides/slide2.xml"))
            root = ET.fromstring(derived.read("ppt/slides/slide1.xml"))
        tree = root.find(".//" + f"{{{P}}}spTree")
        self.assertIsNone(root.find(f"{{{P}}}timing"))
        ids = []
        kinds = []
        for child in tree:
            kind = child.tag.rsplit("}", 1)[-1]
            if kind not in {"sp", "pic", "graphicFrame", "grpSp", "cxnSp", "contentPart"}:
                continue
            nv = child.find("./*/" + f"{{{P}}}cNvPr")
            ids.append(int(nv.attrib["id"]))
            kinds.append(kind)
        self.assertEqual(ids, [2])
        static_shape = next(child for child in tree if child.tag.rsplit("}", 1)[-1] == "sp")
        static_name = static_shape.find("./*/" + f"{{{P}}}cNvPr").attrib["name"]
        self.assertEqual(static_name, "Shape 2")
        derivative = parse_presentation(destination)
        self.assertEqual(derivative.slides[0].groups, ())
        self.assertEqual(set(derivative.slides[0].shape_ids), {2})

        mid = self.temp_dir / "mid-state.pptx"
        hidden_mid = set(slide.animated_shape_ids) - set(tasks[1].visible_shape_ids)
        write_visible_state(self.fixture, mid, slide.part, hidden_mid)
        with zipfile.ZipFile(mid) as derived:
            root_mid = ET.fromstring(derived.read("ppt/slides/slide1.xml"))
        tree_mid = root_mid.find(".//" + f"{{{P}}}spTree")
        visible_kinds = {}
        for child in tree_mid:
            kind = child.tag.rsplit("}", 1)[-1]
            if kind not in {"sp", "pic", "graphicFrame", "grpSp", "cxnSp", "contentPart"}:
                continue
            nv = child.find("./*/" + f"{{{P}}}cNvPr")
            visible_kinds[int(nv.attrib["id"])] = kind
        self.assertEqual(visible_kinds, {2: "sp", 5: "sp", 6: "graphicFrame", 7: "sp"})

    def test_ffmpeg_and_ffprobe_explicit_overrides_and_missing_fail(self) -> None:
        ffmpeg = self.temp_dir / "my-ffmpeg.exe"
        ffprobe = self.temp_dir / "my-ffprobe.exe"
        ffmpeg.write_bytes(b"")
        ffprobe.write_bytes(b"")
        self.assertEqual(_find_ffmpeg(ROOT, ffmpeg), ffmpeg.resolve())
        self.assertEqual(_find_ffprobe(ROOT, ffprobe), ffprobe.resolve())
        with self.assertRaises(ToolUnavailableError) as missing_ffmpeg:
            _find_ffmpeg(ROOT, self.temp_dir / "missing-ffmpeg.exe")
        self.assertIn("COURSEWARE_FFMPEG", str(missing_ffmpeg.exception))
        with self.assertRaises(ToolUnavailableError) as missing_probe:
            _find_ffprobe(ROOT, self.temp_dir / "missing-ffprobe.exe")
        self.assertIn("COURSEWARE_FFPROBE", str(missing_probe.exception))

    def test_clip_frame_quantisation_has_zero_first_and_one_last_alpha(self) -> None:
        expected = {450: 14, 770: 23, 690: 21, 850: 26, 1100: 33, 650: 20, 1210: 36}
        self.assertEqual({duration: clip_frame_count(duration) for duration in expected}, expected)
        self.assertEqual(_ffmpeg_fade_frames(450, 0, 450), (14, 0, 13))
        for duration in expected:
            frames = clip_frame_count(duration)
            self.assertEqual(clip_alpha(duration, 0, frames, 0, 450), 0.0)
            self.assertEqual(clip_alpha(duration, frames - 1, frames, duration - 450, 450), 1.0)
            self.assertAlmostEqual(clip_alpha(duration, frames - 1, frames, 0, 450), 1.0)
        self.assertAlmostEqual(clip_alpha(1210, 7, 36, 0, 450), (7 * 1210 / 35) / 450, places=12)
        self.assertAlmostEqual(clip_alpha(1210, 7, 36, 200, 450), (7 * 1210 / 35 - 200) / 450, places=12)
        self.assertEqual(clip_alpha(1210, 7, 36, 400, 450), 0.0)

    def test_ffmpeg_native_forward_sprite_and_reverse_command_construction(self) -> None:
        ffmpeg = Path(r"C:\portable-tools\ffmpeg.exe")
        before, after, sprite, output = self.temp_dir / "before.webp", self.temp_dir / "after.webp", self.temp_dir / "sprite.png", self.temp_dir / "forward.webm"
        sprite_command = _ffmpeg_sprite_command(ffmpeg, before, after, sprite)
        sprite_text = " ".join(sprite_command)
        self.assertEqual(sprite_command[0], str(ffmpeg))
        for token in ("blend=all_expr='if(eq(A,B),0,255)'", "format=gbrp", "geq=r=", "alphamerge", "-pix_fmt rgba"):
            self.assertIn(token, sprite_text)
        self.assertEqual(sprite_command[-1], str(sprite.resolve()))
        forward = _ffmpeg_overlay_forward_command(ffmpeg, before, sprite, output, 450)
        graph = forward[forward.index("-filter_complex") + 1]
        self.assertIn("fade=t=in:start_frame=0:nb_frames=13:alpha=1", graph)
        self.assertIn("overlay=format=rgb:shortest=1", graph)
        self.assertIn("scale=out_color_matrix=bt709:out_range=tv", graph)
        self.assertIn("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv", graph)
        self.assertEqual(forward[forward.index("-frames:v") + 1], "14")
        self.assertEqual(forward[forward.index("-c:v") + 1], "libvpx-vp9")
        self.assertEqual(forward[forward.index("-lossless") + 1], "1")
        self.assertEqual(forward[forward.index("-b:v") + 1], "0")
        self.assertEqual(forward[forward.index("-g") + 1], "6")
        self.assertEqual(forward[forward.index("-r") + 1], "30")
        self.assertEqual(forward[forward.index("-pix_fmt") + 1], "yuv420p")
        for option in ("-an", "-row-mt", "-colorspace", "-color_primaries", "-color_trc", "-color_range"):
            self.assertIn(option, forward)
        self.assertEqual(forward[forward.index("-colorspace") + 1], "bt709")
        self.assertNotIn("powerpoint", " ".join(forward).lower())

    def test_ffmpeg_additive_raw_encoder_and_reverse_commands(self) -> None:
        ffmpeg = Path(r"C:\portable-tools\ffmpeg.exe")
        output, reverse = self.temp_dir / "raw-forward.webm", self.temp_dir / "reverse.webm"
        raw_command = _ffmpeg_raw_forward_command(ffmpeg, output, 36, 1920, 1080)
        for pair in (("-f", "rawvideo"), ("-pix_fmt", "rgb24"), ("-video_size", "1920x1080"), ("-framerate", "30"), ("-i", "pipe:0"), ("-frames:v", "36"), ("-c:v", "libvpx-vp9"), ("-lossless", "1"), ("-b:v", "0"), ("-g", "6"), ("-r", "30")):
            position = raw_command.index(pair[0])
            self.assertEqual(raw_command[position + 1], pair[1])
        last_pix_fmt = len(raw_command) - 1 - raw_command[::-1].index("-pix_fmt")
        self.assertEqual(raw_command[last_pix_fmt + 1], "yuv420p")
        self.assertIn("scale=out_color_matrix=bt709:out_range=tv", raw_command[raw_command.index("-vf") + 1])
        self.assertIn("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv", raw_command[raw_command.index("-vf") + 1])
        self.assertIn("-an", raw_command)
        reverse_command = _ffmpeg_reverse_command(ffmpeg, output, reverse, 36)
        graph = reverse_command[reverse_command.index("-filter_complex") + 1]
        self.assertIn("[0:v]reverse", graph)
        self.assertIn("color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv", graph)
        self.assertEqual(reverse_command[reverse_command.index("-frames:v") + 1], "36")
        self.assertEqual(reverse_command[reverse_command.index("-c:v") + 1], "libvpx-vp9")
        self.assertEqual(reverse_command[reverse_command.index("-lossless") + 1], "1")
        self.assertEqual(reverse_command[reverse_command.index("-g") + 1], "6")
        self.assertIn("-an", reverse_command)

    def test_additive_compositor_handles_overlapping_deltas_independently(self) -> None:
        s0 = bytes([100, 100, 100])
        s1 = bytes([200, 150, 100])
        s2 = bytes([150, 130, 180])
        states = [s0, s1, s2]
        layers = [_delta_layer(s0, s1), _delta_layer(s1, s2)]
        self.assertEqual(len(layers[0][0]), 1)
        self.assertEqual(len(layers[1][0]), 1)
        self.assertEqual(_compose_additive_frame(states, layers, [0.0, 0.0]), s0)
        self.assertEqual(_compose_additive_frame(states, layers, [0.5, 0.25]), bytes([138, 120, 120]))
        self.assertEqual(_compose_additive_frame(states, layers, [1.0, 0.0]), s1)
        self.assertEqual(_compose_additive_frame(states, layers, [1.0, 1.0]), s2)
        clamped = _delta_layer(bytes([0, 250, 10]), bytes([255, 0, 20]))
        self.assertEqual(_compose_additive_frame([bytes([0, 250, 10]), bytes([255, 0, 20])], [clamped], [1.0]), bytes([255, 0, 20]))

    def _assert_unsupported(self, path: Path, *fragments: str) -> None:
        with self.assertRaises(UnsupportedEffectError) as caught:
            parse_presentation(path)
        error = caught.exception
        self.assertEqual(error.source_name, path.name)
        self.assertEqual(error.slide_number, 1)
        self.assertTrue(error.node_id)
        for fragment in fragments:
            self.assertIn(fragment, str(error))
        self.assertIn(path.name, str(error))
        self.assertIn("slide 1", str(error))
        self.assertIn("node ", str(error))

    def test_unsupported_exit_fade_is_explicit(self) -> None:
        self._assert_unsupported(self.bad_exit, "node 5", "presetClass='exit'")

    def test_unsupported_filter_is_explicit(self) -> None:
        self._assert_unsupported(self.bad_filter, "node 5", "filter='wipe'")

    def test_paragraph_target_is_rejected_instead_of_dropping_animation(self) -> None:
        self._assert_unsupported(self.bad_paragraph, "node 5", "whole shapes/charts")

    def test_motion_behavior_is_rejected(self) -> None:
        self._assert_unsupported(self.bad_motion, "node 5", "<animMotion>")

    def test_bundled_real_sources_have_expected_inventory(self) -> None:
        decks = load_catalog(ROOT / "courseware" / "catalog.json")
        self.assertEqual([deck.id for deck in decks], ["ecological-footprint-cases", "personal-to-region-report"])
        self.assertEqual([deck.path.name for deck in decks], ["final(2).pptx", "李逸翔汇报_修改版(1)(1).pptx"])
        self.assertEqual([deck.sha256 for deck in decks], ["31f4c0a4c78735b5763dee64732a3fc89a8b62b923d3541a42f494ab3a3076ef", "007b1f014a90a8972ff5f1c51880695fdf81dc75a697b73ff8c8260b2f16dfb7"])
        parsed = [parse_presentation(deck.path) for deck in decks]
        self.assertEqual([len(item.slides) for item in parsed], [4, 3])
        self.assertEqual([sum(len(slide.groups) for slide in item.slides) for item in parsed], [13, 7])
        self.assertEqual([sum(len(group.effects) for slide in item.slides for group in slide.groups) for item in parsed], [170, 52])
        self.assertEqual(sum(len(slide.groups) for item in parsed for slide in item.slides), 20)
        self.assertEqual(sum(len(group.effects) for item in parsed for slide in item.slides for group in slide.groups), 222)
        effects = [effect for item in parsed for slide in item.slides for group in slide.groups for effect in group.effects]
        self.assertTrue(all(effect.effect == "fade" and effect.duration_ms == 450 for effect in effects))
        self.assertEqual(sorted(set(effect.delay_ms for effect in effects)), [0, 120, 160, 200, 240, 250, 320, 400, 450, 600, 650, 760])
        self.assertTrue(all(slide.transition == {"effect": "fade", "durationMs": 500} for item in parsed for slide in item.slides))
        self.assertEqual(parsed[0].fonts, ("Noto Sans CJK SC",))
        self.assertEqual(parsed[1].fonts, ("微软雅黑",))
        self.assertEqual(font_report(parsed[0].fonts), [{"name": "Noto Sans CJK SC", "status": "substituted", "replacement": "Noto Sans SC"}])
        self.assertEqual(font_report(parsed[1].fonts), [{"name": "微软雅黑", "status": "available"}])
        self.assertEqual(sum(len(plan_render_tasks(slide)) for item in parsed for slide in item.slides), 41)
        expected_durations = [
            [450] * 13,
            [770, 690, 850, 1100, 650, 1210, 450],
        ]
        expected_batches = [
            [1] * 13,
            [3, 3, 3, 4, 2, 5, 1],
        ]
        for index, presentation in enumerate(parsed):
            groups = [group for slide in presentation.slides for group in slide.groups]
            self.assertEqual([clip_duration_ms(group) for group in groups], expected_durations[index])
            self.assertEqual([len(group_delay_batches(group)) for group in groups], expected_batches[index])
            tasks = [task for slide in presentation.slides for task in plan_render_tasks(slide)]
            hashes = {(task.slide_number, task.key): f"{task.slide_number}-{task.key}" for task in tasks}
            frame_paths, _owners = assign_frame_paths(tasks, hashes)
            manifest = build_manifest(decks[index], presentation, frame_paths)
            encoded_clips = [group["clip"] for slide in manifest["slides"] for group in slide["groups"]]
            self.assertEqual(len(encoded_clips), len(expected_durations[index]))
            for slide in presentation.slides:
                for group_index, group in enumerate(slide.groups):
                    encoded_clip = manifest["slides"][slide.number - 1]["groups"][group_index]["clip"]
                    base_name = f"clips/slide-{slide.number:03d}-group-{group_index + 1:03d}"
                    self.assertEqual(encoded_clip["forward"], base_name + "-forward.webm")
                    self.assertEqual(encoded_clip["reverse"], base_name + "-reverse.webm")
                    position = sum(len(other.groups) for other in presentation.slides[:slide.number - 1]) + group_index
                    self.assertEqual(encoded_clip["durationMs"], expected_durations[index][position])
                    start_key = "initial" if group_index == 0 else f"group-{group_index - 1}-delay-{max(e.delay_ms for e in slide.groups[group_index - 1].effects)}"
                    self.assertEqual(encoded_clip["startFrame"], frame_paths[(slide.number, start_key)])
                    self.assertEqual(encoded_clip["endFrame"], frame_paths[(slide.number, f"group-{group_index}-delay-{max(e.delay_ms for e in group.effects)}")])
        self.assertEqual(sum(clip_frame_count(value) for values in expected_durations for value in values), 355)


if __name__ == "__main__":
    unittest.main()
