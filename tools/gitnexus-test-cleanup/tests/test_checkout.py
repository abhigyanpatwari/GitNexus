"""Repository integration checks for the development-only skill."""
from pathlib import Path
import unittest


SKILL = Path(__file__).resolve().parents[1]
ROOT = SKILL.parents[1]


@unittest.skipUnless((ROOT / "gitnexus/package.json").is_file(), "requires the GitNexus checkout")
class Checkout(unittest.TestCase):
    def test_both_agents_resolve_the_same_checkout_files(self):
        for agent, instructions in ((".agents", "AGENTS.md"), (".claude", "CLAUDE.md")):
            with self.subTest(agent=agent):
                entry = ROOT / agent / "skills" / SKILL.name
                self.assertIn(f"](tools/{SKILL.name}/SKILL.md)", (ROOT / instructions).read_text())
                self.assertTrue(entry.samefile(SKILL))
                self.assertTrue((entry / "SKILL.md").is_file())
                self.assertTrue((entry / "scripts/cleanup.py").is_file())

    def test_cleanup_is_absent_from_distributed_skills(self):
        for package in ("gitnexus", "gitnexus-claude-plugin", "gitnexus-cursor-integration",
                        "gitnexus-factory-plugin"):
            with self.subTest(package=package):
                skills = ROOT / package / "skills"
                self.assertFalse((skills / SKILL.name).exists())
                self.assertFalse((skills / (SKILL.name + ".md")).exists())
