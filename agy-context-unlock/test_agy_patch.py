#!/usr/bin/env python3
"""Unit tests for agy-patch.py Gate 4B x86-64 OneHarness dispatch scanner."""

import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("agy_patch", os.path.join(HERE, "agy-patch.py"))
AP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(AP)


class Gate4BX86Test(unittest.TestCase):
    def _run_gate4b(self, body_bytes):
        data = bytearray(b"\x90" * 0x100 + body_bytes + b"\x90" * 0x40)
        funcs = {AP.FUNC_ONEHARNESS_STEP: (0x100, len(body_bytes))}
        changed1, msg1 = AP.patch_gate4b_oneharness_user_input(data, funcs, 0x140001000, 0, "x86-64")
        changed2, msg2 = AP.patch_gate4b_oneharness_user_input(data, funcs, 0x140001000, 0, "x86-64")
        return bytes(data[0x100:0x100 + len(body_bytes)]), changed1, msg1, changed2, msg2

    def test_agy_1_5_27_with_66_90_alignment_nop_between_xor_and_jmp(self):
        # Exact bytes observed in G:\agy\agy.exe 1.5.27 at stepToMessage + 0x948:
        #   cmp $0x0e,%edx ; jne +0x0a
        #   mov 0x240(%rsp),%rdi ; jmp +0x13 (-> +0x22)
        #   cmp $0x17,%edx ; jne +0x06
        #   xor %edi,%edi ; 66 90 (2-byte NOP) ; jmp +0x08 (-> +0x22)
        #   mov 0x238(%rsp),%rdi
        #   test %rdi,%rdi
        body = bytes.fromhex(
            "83fa0e"
            "750a"
            "488bbc2440020000"
            "eb13"
            "83fa17"
            "7506"
            "31ff"
            "6690"
            "eb08"
            "488bbc2438020000"
            "4885ff"
        )
        patched, c1, msg1, c2, msg2 = self._run_gate4b(body)
        self.assertTrue(c1, msg1)
        self.assertFalse(c2, msg2)
        self.assertIn("already patched", msg2)
        # 8-byte mov replaced by `xor %edi,%edi` + 6x NOP; trailing `eb 13` preserved.
        self.assertEqual(patched[5:13], bytes.fromhex("31ff909090909090"))
        self.assertEqual(patched[13:15], bytes.fromhex("eb13"))

    def test_alignment_nops_after_fallthrough_jmp_and_around_xor(self):
        # Alignment NOPs both after 0x0e fallthrough jmp (before cmp $0x17) and around xor.
        mov_64k = bytes.fromhex("488bbc2440020000")
        mov_16k = bytes.fromhex("488bbc2438020000")
        c17_body = bytes.fromhex("90" "31ff" "0f1f4000") + b"\xeb" + bytes([len(mov_16k)])
        merge_disp_0e = 2 + 3 + 2 + len(c17_body) + len(mov_16k)
        fall = mov_64k + bytes([0xEB, merge_disp_0e]) + bytes.fromhex("6690")
        body = (
            bytes.fromhex("83fa0e")
            + bytes([0x75, len(fall)])
            + fall
            + bytes.fromhex("83fa17")
            + bytes([0x75, len(c17_body)])
            + c17_body
            + mov_16k
            + bytes.fromhex("4885ff")
        )
        patched, c1, msg1, c2, msg2 = self._run_gate4b(body)
        self.assertTrue(c1, msg1)
        self.assertFalse(c2, msg2)
        self.assertIn("already patched", msg2)
        self.assertEqual(patched[5:5 + len(mov_64k)], bytes.fromhex("31ff909090909090"))

    def test_classic_unpadded_jne_fallthrough_still_matches(self):
        body = bytes.fromhex(
            "83fa0e"
            "750a"
            "488bbc2440020000"
            "eb11"
            "83fa17"
            "7504"
            "31ff"
            "eb08"
            "488bbc2438020000"
            "4885ff"
        )
        patched, c1, msg1, c2, msg2 = self._run_gate4b(body)
        self.assertTrue(c1, msg1)
        self.assertFalse(c2, msg2)
        self.assertEqual(patched[5:13], bytes.fromhex("31ff909090909090"))


class Gate3BX86Test(unittest.TestCase):
    def test_agy_1_5_30_inner_helper_je_polarity(self):
        # Exact call + HasFlag check observed in G:\agy\agy.exe 1.5.30 inside
        # config.applyCheckpointExperimentOverride:
        #   call selectCheckpointExperimentKey ; ... ; call rdx ; nop ; test al,al ; je +0x63
        #   -> patched to jmp +0x63 (0xeb 0x63) skipping override to return defaultCp.
        sel_off = 0x100
        fn_off = 0x200
        call_rel = 0x10
        disp = sel_off - (fn_off + call_rel + 5)
        body = bytearray(b"\x90" * 0x100)
        body[call_rel] = 0xE8
        body[call_rel + 1:call_rel + 5] = disp.to_bytes(4, "little", signed=True)
        body[0x30:0x34] = bytes.fromhex("84c07463")
        data = bytearray(b"\x90" * fn_off + body + b"\x90" * 0x40)
        funcs = {
            AP.FUNC_SELECT_EXP_KEY: (sel_off, 0x40),
            AP.FUNC_EXP_CHECKPOINT_INNER: (fn_off, len(body)),
            AP.FUNC_EXP_CHECKPOINT: (fn_off + len(body), 0x20),
        }
        c1, msg1 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x140001000, 0, "x86-64")
        c2, msg2 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x140001000, 0, "x86-64")
        self.assertTrue(c1, msg1)
        self.assertIn(AP.FUNC_EXP_CHECKPOINT_INNER, msg1)
        self.assertFalse(c2, msg2)
        self.assertIn("already patched", msg2)
        self.assertEqual(bytes(data[fn_off + 0x30:fn_off + 0x34]), bytes.fromhex("84c0eb63"))

    def test_classic_outer_jne_polarity_still_matches(self):
        sel_off = 0x100
        fn_off = 0x200
        call_rel = 0x10
        disp = sel_off - (fn_off + call_rel + 5)
        body = bytearray(b"\x90" * 0x80)
        body[call_rel] = 0xE8
        body[call_rel + 1:call_rel + 5] = disp.to_bytes(4, "little", signed=True)
        body[0x30:0x34] = bytes.fromhex("84c07520")
        data = bytearray(b"\x90" * fn_off + body + b"\x90" * 0x40)
        funcs = {
            AP.FUNC_SELECT_EXP_KEY: (sel_off, 0x40),
            AP.FUNC_EXP_CHECKPOINT: (fn_off, len(body)),
        }
        c1, msg1 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x140001000, 0, "x86-64")
        c2, msg2 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x140001000, 0, "x86-64")
        self.assertTrue(c1, msg1)
        self.assertFalse(c2, msg2)
        self.assertEqual(bytes(data[fn_off + 0x30:fn_off + 0x34]), bytes.fromhex("84c09090"))

    def test_arm64_tbz_fallback_packs_branch_bytes(self):
        # Verify arm64 Gate 3B fallback encodes `b <target>` into bytearray via struct.pack_into without TypeError.
        import struct
        sel_off = 0x100
        fn_off = 0x200
        bl_rel = 0x08
        body = bytearray(b"\x1f\x20\x03\xd5" * 16)  # 16 NOPs (0x40 bytes)
        struct.pack_into("<I", body, bl_rel, AP.encode_bl(0x100000000 + fn_off + bl_rel, 0x100000000 + sel_off))
        struct.pack_into("<I", body, 0x10, 0xD63F0040)  # blr x2
        struct.pack_into("<I", body, 0x14, 0x360000A0)  # tbz w0, #0, +0x14 (5 insns forward -> +0x28)
        data = bytearray(b"\x00" * fn_off + body + b"\x00" * 0x40)
        funcs = {
            AP.FUNC_SELECT_EXP_KEY: (sel_off, 0x20),
            AP.FUNC_EXP_CHECKPOINT_INNER: (fn_off, len(body)),
        }
        c1, msg1 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x100000000, 0, "arm64")
        c2, msg2 = AP.patch_gate3b_exp_checkpoint(data, funcs, 0x100000000, 0, "arm64")
        self.assertTrue(c1, msg1)
        self.assertFalse(c2, msg2)
        self.assertIn("already patched", msg2)
        expected = struct.pack("<I", AP.encode_b(0x100000000 + fn_off + 0x14, 0x100000000 + fn_off + 0x28))
        self.assertEqual(bytes(data[fn_off + 0x14:fn_off + 0x18]), expected)


class Gate1And2Agy160Test(unittest.TestCase):
    def test_gate1_skips_when_retired_in_agy_1_6_0(self):
        data = bytearray(b"\x90" * 0x200)
        funcs = {AP.FUNC_STORE_AUTO_COMPACT: (0x100, 0x40)}
        changed, msg = AP.patch_gate1_ui(data, funcs, 0x140001000, 0, "x86-64")
        self.assertFalse(changed)
        self.assertIn("retired in agy >= 1.6.0", msg)
        self.assertIn(AP.FUNC_STORE_AUTO_COMPACT, msg)

    def test_gate1_still_errors_without_auto_compact_symbol(self):
        data = bytearray(b"\x90" * 0x200)
        with self.assertRaises(AP.PatchError) as ctx:
            AP.patch_gate1_ui(data, {}, 0x140001000, 0, "x86-64")
        self.assertIn(AP.FUNC_OFFERS, str(ctx.exception))

    def test_gate2_skips_when_retired_in_agy_1_6_0(self):
        data = bytearray(b"\x90" * 0x200)
        funcs = {
            AP.FUNC_STORE_CW: (0x80, 0x40),
            AP.FUNC_STORE_AUTO_COMPACT: (0x100, 0x40),
        }
        changed, msg = AP.patch_gate2_store(data, funcs, 0x140001000, 0, "x86-64")
        self.assertFalse(changed)
        self.assertIn("retired in agy >= 1.6.0", msg)
        self.assertIn(AP.FUNC_STORE_AUTO_COMPACT, msg)

    def test_gate2_still_errors_without_auto_compact_symbol(self):
        data = bytearray(b"\x90" * 0x200)
        funcs = {AP.FUNC_STORE_CW: (0x80, 0x40)}
        with self.assertRaises(AP.PatchError) as ctx:
            AP.patch_gate2_store(data, funcs, 0x140001000, 0, "x86-64")
        self.assertIn(AP.FUNC_STORE_CHOICE, str(ctx.exception))

    def test_gate1_and_gate2_still_patch_pre_1_6_binaries(self):
        data = bytearray(b"\x90" * 0x300)
        funcs = {
            AP.FUNC_OFFERS: (0x40, 0x20),
            AP.FUNC_STORE_CW: (0x80, 0x40),
            AP.FUNC_STORE_CHOICE: (0x120, 0x40),
        }
        c1, _ = AP.patch_gate1_ui(data, funcs, 0x140001000, 0, "x86-64")
        c1_again, m1_again = AP.patch_gate1_ui(data, funcs, 0x140001000, 0, "x86-64")
        c2, _ = AP.patch_gate2_store(data, funcs, 0x140001000, 0, "x86-64")
        c2_again, m2_again = AP.patch_gate2_store(data, funcs, 0x140001000, 0, "x86-64")
        self.assertTrue(c1)
        self.assertFalse(c1_again)
        self.assertIn("already patched", m1_again)
        self.assertTrue(c2)
        self.assertFalse(c2_again)
        self.assertIn("already patched", m2_again)


if __name__ == "__main__":
    unittest.main()
