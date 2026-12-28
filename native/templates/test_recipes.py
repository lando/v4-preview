"""Offline file digests from the TypeScript CLI at c5f904d, using demo-site."""
from hashlib import sha256
import json

import yaml

import test_cli

LANDOFILES = [
    ('node-postgres', (),
     "cec01d05b0d84afaf8a9a16076cc4a150dd2a82bf159598e3d738de1e770d0f6"),
    ('rails', ('--answer=database=postgres',),
     "d9877022f6f53bb6aae85611ca3d9c3630c05292be3c9f3050a81765be3f282d"),
    ('rails', ('--answer=database=sqlite',),
     "37cede2de4466f3c4f94fb339f1023fb82beeb5d2abfb28529a7bd687eb54369"),
    ('mean', ('--answer=node=lts', '--answer=redis=false'),
     "0a44b1e01ba192d86a29347915361e870c56fdb1238d037eab933d247aebf63d"),
    ('mean', ('--answer=node=lts', '--answer=redis=true'),
     "75ac4213ea2f480b8ce2fad8963d61978fa1e565be809fd4033638f479bf4263"),
    ('mean', ('--answer=node=22', '--answer=redis=false'),
     "8af50f0b04be3fbd95682d8f38a27a598c90cc146df946c60dc18d7356fd2dd4"),
    ('mean', ('--answer=node=22', '--answer=redis=true'),
     "b6c777d6f503df66135cbadfd85273940a40a9a8d309f018fc3eed3f1cd7987b"),
    ('mean', ('--answer=node=24', '--answer=redis=false'),
     "a058f7632ae34d08b98feba31797b94dae8d02b6843287e116ef44e6d747ea29"),
    ('mean', ('--answer=node=24', '--answer=redis=true'),
     "3d5eb486ae66cf6711e504a099c448c1d15d63d4563294021e68153117a47d38"),
    ('mean', ('--answer=node=26', '--answer=redis=false'),
     "df56116e859f7ac577e8db5a14ffc19c721713023d2baad38227c07543a44b15"),
    ('mean', ('--answer=node=26', '--answer=redis=true'),
     "ab24408c6e92a12a81e57141661b83a1cc654c80f3c6e814073711e16096cd10"),
]
AUXILIARY = {
    "node-postgres": {
        "package.json": "52c6751f8d5fb120dcc2252eec26c94310f607e898e8cdc6e2e30611da9d81da",
        "server.js": "5a049f4c5e837e659db1b9bad61895573fb5312df52215371ed18e5bd418a236"
    },
    "rails": {
        "Gemfile": "2626800dfc7a9e4fdff7441d002834a4d510dc727c23f3100c3a7b07e77e764d"
    },
    "mean": {
        "package.json": "8ae3408f7efb9c7c0c88e0f68c6cdfc932a863d80a28ae9398750ac0729f1e4b",
        "server.js": "c07e77349b038b948347a86e1b50a67170f5f952ca1606c2f0538035d8bea452",
        "welcome.html": "2ecd8ebbc9531c0a2f1e943b99108286d088fbfb7873ac913c8bee0a45ad2322"
    }
}


class RecipeTests(test_cli.CliFixture):
    def test_all_reference_outputs(self):
        for index, (template, flags, digest) in enumerate(LANDOFILES):
            with self.subTest(template=template, flags=flags):
                work = self.root / str(index)
                work.mkdir()
                args = (template, "demo-site", *flags)
                planned = self.machine("templates:validate", *args, cwd=work)
                self.assertEqual(planned, self.machine("create", *args, "--dry-run", cwd=work))
                self.assertFalse(list(work.iterdir()))
                created = self.machine("create", *args, "--yes", cwd=work)
                self.assertEqual(created["consent"], "exempt")
                self.assertIs(created["started"], False)
                root = work / "demo-site"
                expected = {**AUXILIARY[template], ".lando.yml": digest}
                self.assertEqual({p.name: sha256(p.read_bytes()).hexdigest() for p in root.iterdir()}, expected)
                self.assertEqual({f["path"]: f["digest"] for f in created["files"]}, expected)
                self.assertEqual(planned["files"][-1].pop("added"), (root / ".lando.yml").read_text().splitlines())
                self.assertEqual(planned["files"], created["files"])

    def test_names_and_flags(self):
        for template in AUXILIARY:
            result = self.machine("create", template, template, "--name", "yes")
            root = self.root / template
            self.assertEqual(result["lando"]["app"], "yes")
            self.assertEqual(yaml.safe_load((root / ".lando.yml").read_bytes())["name"], "yes")
            if template != "rails":
                expected = template if template == "mean" else "yes"
                self.assertEqual(json.loads((root / "package.json").read_bytes())["name"], expected)
        created = self.invoke("create", "mean", "My App", "--node=24", "--redis", "yes")
        self.assertTrue(created.stdout.endswith(b"Next:\n  cd 'My App'\n  lando start\n"), created)
        self.assertEqual(yaml.safe_load((self.root / "My App/.lando.yml").read_bytes())["recipe"]["options"],
                         {"node": "24", "redis": True})

    def test_choice_index_and_numeric_labels(self):
        for value in ("22", "2", "02", " 002 "):
            result = self.machine("templates:validate", "mean", "--node=" + value, "--redis=on")
            self.assertEqual(result["answers"], {"node": "22", "redis": True})
        self.machine("templates:validate", "mean", "--node=022", error="PromptValidationError")
        self.machine("templates:validate", "rails", "--database=0", error="PromptValidationError")

    def test_no_write_on_bad_input(self):
        for name in ("GLOBAL", "Global_0123456789abcdef", "scratch-abc-012345"):
            self.machine("create", "mean", name, error="AppIdReservedError")
        for name in ("../escape", ".git", "a/b", "{{ answer }}", "name\n", "NUL", "not:yaml"):
            self.machine("create", "rails", name, error="TemplateTargetError")
        for template, flag in (("rails", "--database=unknown"), ("mean", "--node=19"), ("mean", "--redis=x")):
            self.machine("create", template, "bad", flag, error="PromptValidationError")
        for flag in ("--add", "--trust", "--approve", "--answers", "--project", "--answer=secret=x"):
            self.machine("create", "mean", "bad", flag, error="InvalidCliInvocationError")
        self.assertEqual(list(self.root.iterdir()), [self.cli])
