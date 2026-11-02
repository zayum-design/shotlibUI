"""ir-sidecar 锁定台词纯函数测试(不需要 GPU/网络)"""
from __future__ import annotations

import importlib.util
import unittest
from copy import deepcopy
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("ir-sidecar.py")
SPEC = importlib.util.spec_from_file_location("ir_sidecar", MODULE_PATH)
assert SPEC and SPEC.loader
ir_sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ir_sidecar)


class LockedDialogueTest(unittest.TestCase):
    def test_extract_language_whitespace_picture_and_order(self):
        prompt = (
            "{下午三点，门给你们留着。敢来就行。}\n"
            "<d>[中文] 第一行\n\t第二行</d>"
            "<d>[English] Hello.</d>"
            "凯悦<Picture 10>婚礼酒店{笑得真刺眼。}"
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(prompt),
            [
                ("Chinese", "下午三点，门给你们留着。敢来就行。"),
                ("Chinese", "第一行 第二行"),
                ("English", "Hello."),
                ("Chinese", "笑得真刺眼。"),
            ],
        )

    def test_unknown_language_and_nested_brace_not_duplicated(self):
        prompt = (
            "<d>[粤语] {洗唔洗手?}</d>"
            "<d>[Chinese] {嵌套只算一次}</d>"
            "{English only}"
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(prompt),
            [("Chinese", "{嵌套只算一次}")],
        )

    @staticmethod
    def _messages():
        return [
            {"role": "system", "content": "固定系统提示词"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "【原始提示词】\n甲{第一句。}乙<d>[中文] 第二句。</d>"},
                    {"type": "image_url", "image_url": {"url": "https://oss/image.png"}},
                ],
            },
        ]

    def test_injection_is_idempotent_and_preserves_other_parts(self):
        messages = self._messages()
        original = deepcopy(messages)

        first = ir_sidecar.inject_locked_dialogue_guard(messages)
        once = deepcopy(messages)
        second = ir_sidecar.inject_locked_dialogue_guard(messages)

        self.assertEqual(first, {"action": "injected", "count": 2})
        self.assertEqual(second, {"action": "already_present", "count": 2})
        self.assertEqual(messages, once)
        self.assertEqual(messages[0], original[0])
        self.assertEqual(messages[1]["content"][1], original[1]["content"][1])
        text = messages[1]["content"][0]["text"]
        self.assertEqual(text.count("【锁定台词——最高优先级"), 1)
        self.assertEqual(text.count("[DIALOGUE-1]"), 1)
        self.assertEqual(text.count("<d>[Chinese] 第一句。</d>"), 1)

    def test_no_dialogue_is_byte_identical_even_on_second_run(self):
        messages = [
            {
                "role": "user",
                "content": [{"type": "text", "text": "【原始提示词】\n{English only}<d>[粤语] 保留原文</d>"}],
            }
        ]
        original = deepcopy(messages)
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "no_dialogue", "count": 0},
        )
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "no_dialogue", "count": 0},
        )
        self.assertEqual(messages, original)

    def test_language_tag_whitespace_is_canonical(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("<d>[ Chinese ] 你好。</d>"),
            [("Chinese", "你好。")],
        )

    def test_stale_guard_is_removed_when_source_has_no_valid_dialogue(self):
        messages = [
            {
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": (
                        "【原始提示词】\n{English only}<d>[粤语] 保留原文</d>"
                        "\n\n【锁定台词——最高优先级,输出前逐句核对】"
                        "\n[DIALOGUE-1] <d>[粤语] 保留原文</d>"
                    ),
                }],
            }
        ]
        self.assertEqual(
            ir_sidecar.inject_locked_dialogue_guard(messages),
            {"action": "removed_stale", "count": 0},
        )
        text = messages[0]["content"][0]["text"]
        self.assertNotIn("【锁定台词——最高优先级", text)
        self.assertNotIn("[DIALOGUE-1]", text)
        self.assertIn("{English only}<d>[粤语] 保留原文</d>", text)

    def test_authoritative_audio_metadata_is_used_idempotently(self):
        messages = self._messages()
        metadata = [
            {
                "text": "曼曼？！你怎么——",
                "language": "Chinese",
                "speaker": "苏杰",
                "openEnded": True,
            },
            {
                "text": "人不到，宅子契和账底一块儿送侯府！",
                "language": "Chinese",
                "voiceover": {"source": "outside_door", "cue": "门外画外音"},
            },
        ]
        first = ir_sidecar.inject_locked_dialogue_guard(messages, metadata)
        once = deepcopy(messages)
        second = ir_sidecar.inject_locked_dialogue_guard(messages, metadata)
        self.assertEqual(first["count"], 2)
        self.assertEqual(second["action"], "already_present")
        self.assertEqual(messages, once)
        text = messages[1]["content"][0]["text"]
        self.assertIn("说话人归属:保持为「苏杰」", text)
        self.assertIn("必须在原文末尾停止", text)
        self.assertIn("from outside the door", text)
        self.assertIn("off-screen voiceover", text)
        self.assertIn("overall_soundscape", text)

    def test_empty_authoritative_dialogue_removes_stale_guard(self):
        messages = self._messages()
        ir_sidecar.inject_locked_dialogue_guard(messages)
        result = ir_sidecar.inject_locked_dialogue_guard(messages, [])
        self.assertEqual(result, {"action": "removed_stale", "count": 0})
        self.assertNotIn("【锁定台词——最高优先级", messages[1]["content"][0]["text"])

    def test_character_annotation_in_dialogue_is_stripped(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(
                "{巫姑（<Picture 8>，<Picture 4>，苍老威严的老年女声，音色沙哑低沉，"
                "语速缓慢一字一顿，语气多疑冷峻，标准普通话，无明显口音），"
                "那道光救了我，他们不是祸根。}"
            ),
            [("Chinese", "巫姑，那道光救了我，他们不是祸根。")],
        )

    def test_pure_picture_annotation_and_inline_annotation_stripped(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{巫姑（<Picture 1>，<Picture 2>）救了我}"),
            [("Chinese", "巫姑救了我")],
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{住手！巫姑（，，苍老女声）是我师父}"),
            [("Chinese", "住手！巫姑是我师父")],
        )

    def test_legitimate_parentheses_preserved(self):
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues(
                "{你（还愣着干什么？）倒是说话啊}"
            ),
            [("Chinese", "你（还愣着干什么？）倒是说话啊")],
        )
        self.assertEqual(
            ir_sidecar.extract_locked_dialogues("{我叫（停顿）巫姑}"),
            [("Chinese", "我叫（停顿）巫姑")],
        )

    def test_picture_is_removed_only_from_guard_dialogue(self):
        messages = [
            {
                "role": "user",
                "content": [{"type": "text", "text": "【原始提示词】\n{凯悦<Picture 10>婚礼酒店，敢来就行。}"}],
            }
        ]
        ir_sidecar.inject_locked_dialogue_guard(messages)
        text = messages[0]["content"][0]["text"]
        self.assertIn("凯悦<Picture 10>婚礼酒店，敢来就行。", text)
        self.assertIn("<d>[Chinese] 凯悦婚礼酒店，敢来就行。</d>", text)


if __name__ == "__main__":
    unittest.main()
