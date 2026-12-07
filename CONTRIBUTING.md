# Contributing to LiveBridge

Thank you for looking. LiveBridge has one maintainer, so every outside pair of eyes helps: a corrected translation,
a report about a language pair nobody has measured, a missing test, a clearer paragraph.

Most of it needs **no API keys, no Mac and no audio hardware**.

## Ways to help

| What | You need | Start here |
|---|---|---|
| Fix or review the interface text in Uzbek, Russian or Turkish | To speak the language natively or fluently | [Translating the interface](#translating-the-interface) |
| Add a new interface language | The same, and patience for 357 short strings | [Adding a new language](#adding-a-new-language) |
| Tell us how your language pair performs | The app and a few minutes | The **Language pair report** form under [New issue](https://github.com/JaysonKhan/livebridge/issues/new/choose) |
| Documentation, tests, small fixes | Node.js or Flutter | Issues labelled [`good first issue`](https://github.com/JaysonKhan/livebridge/labels/good%20first%20issue) |
| A larger feature | An issue first | [Before a large change](#before-a-large-change) |

## Ground rules

- **Say what you checked, and what you did not.** [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md) separates
  what was measured from what was only written, and pull requests follow the same habit: paste the command and its
  last line, or write "not run". "I could not try this on macOS" is useful; a guess presented as a result is not.
- **No secrets and no speech, anywhere.** Never put API keys, access tokens, recordings or the text of a real
  conversation into an issue, a commit, a test or a log line. The diagnostic log is written to carry no speech, keys
  or tokens ([`docs/privacy.md`](docs/privacy.md)); new code keeps it that way.
- **No test calls a real API.** Tests run against the fake providers or local mock servers. `npm run probe` and
  `npm run bench` are the only tools that reach the real providers, and they need your own paid keys.
- **One topic per pull request.** Do not reformat or tidy lines your change does not need.
- Problems with an account or a payment on the hosted service do not belong in a public issue: use
  **Report a problem** or **Send feedback** inside the app.

## Set up

You only need the tools for the part you touch.

| Part | Where | Tools | Checked on |
|---|---|---|---|
| Gateway, protocol, integration tests | `services/gateway`, `packages/protocol`, `tests/integration` | Node.js 22.18 or newer | macOS, Windows, and Linux in CI |
| App (Dart) | `apps/desktop/lib`, `apps/desktop/test` | Flutter 3.47.0, stable channel (the version CI uses) | macOS and Windows |
| macOS audio engine (Swift) | `apps/desktop/native/LiveBridgeAudio` | Xcode, macOS 14.2 or newer | macOS |
| Windows audio core (C++17) | `apps/desktop/native/livebridge_core` | CMake 3.14 or newer and a C++17 compiler | Windows in CI; on macOS through `tests/run.sh` |

Fork the repository, clone your fork, then:

```bash
npm install
npm run typecheck && npm test                              # gateway, protocol, integration
```

```bash
cd apps/desktop
flutter pub get
flutter analyze && flutter test                            # app
```

Only if you changed a native host:

```bash
(cd apps/desktop/native/LiveBridgeAudio && swift test)     # macOS audio engine
apps/desktop/native/livebridge_core/tests/run.sh           # C++ core with the system compiler, no CMake
```

On Windows the C++ core is built and tested with CMake, as CI does:

```powershell
cmake -S apps/desktop/native/livebridge_core -B build/core
cmake --build build/core --config Release
ctest --test-dir build/core -C Release --output-on-failure
```

### Running the app without keys

The gateway has fake providers: placeholder text and test tones, enough to see the whole flow. The README's
[Quick start](README.md#1-try-it-without-any-keys) has the commands for a Unix shell. In PowerShell:

```powershell
$env:LB_TOKEN = node -e "console.log(require('node:crypto').randomBytes(36).toString('base64'))"
"access token: $env:LB_TOKEN"
$env:PROVIDER_MODE = "fake"; $env:GATEWAY_ACCESS_TOKEN = $env:LB_TOKEN; npm run gateway
```

`http://127.0.0.1:8201/healthz` answers `{"ok":true}` once it is up. In the app choose *I have my own API keys*,
then *Own gateway*, and enter that address and the token.

## Code style

- **Dart:** run `dart format lib test` from `apps/desktop`. The line width is 120 and is read from
  `analysis_options.yaml`, so never pass `--line-length`. `flutter analyze` must report no issues.
- **TypeScript:** Node.js runs the `.ts` files directly, so only syntax that can be erased is allowed: no `enum`, no
  `namespace`, no constructor parameter properties, and type-only imports are written `import type`. `npm run
  typecheck` enforces this. There is no formatter: match the file you are in.
- **Swift and C++:** no formatter either. Match the surrounding code.
- **Interface text:** everything the user reads lives in `apps/desktop/lib/l10n/app_*.arb`, in every language. No
  text literals in widgets.

## Tests

A change in behaviour comes with a test that fails without it.

- Gateway and protocol: `node:test` files in `services/gateway/test`, `packages/protocol/test` and
  `tests/integration` (the helpers there start a gateway with fake providers).
- App: `flutter_test` files in `apps/desktop/test`.
- The wire protocol exists three times (TypeScript, Swift, C++) and all three are tested against the same byte-exact
  fixtures in `packages/protocol/fixtures`. A protocol change touches all of them.

## Commits and pull requests

- Branch from `main`.
- Commit subject: `Area: what changed`, as a plain sentence. For example `Gateway: quiet addresses leave the request
  limiter`, or `Docs: the C++ core's test commands`. Areas used so far include `App`, `Gateway`, `Protocol`,
  `Hosts`, `Docs` and `Infra`.
- Fill in the pull request template: what changed, and how it was checked.
- CI runs the gateway and protocol tests on every pull request, and the app's analysis, tests and Windows build when
  `apps/desktop` changes. Nothing in CI needs keys.

## Translating the interface

The interface text lives in `apps/desktop/lib/l10n/`:

| File | Language |
|---|---|
| `app_en.arb` | English: the template every other file follows |
| `app_uz.arb` | Uzbek |
| `app_ru.arb` | Russian |
| `app_tr.arb` | Turkish |

The Uzbek, Russian and Turkish texts have not been reviewed by native speakers (`IMPLEMENTATION_STATUS.md` says so).
If something reads wrong, stiff or machine-made to you, that is exactly the correction this project needs.

### Fixing existing text

1. Search the `.arb` file of your language for the text you saw in the app. Each line is `"key": "text"`.
2. Change only the text on the right. Keep the key, and keep every `{placeholder}` exactly as `app_en.arb` has it:
   those are replaced with names and numbers while the app runs.
3. Uzbek uses the plain apostrophe `'` (`o'zbek`), never `‘`, `’`, `ʻ` or `ʼ`. A test checks this.
4. **With Flutter installed:** run `flutter pub get` in `apps/desktop` (it regenerates the
   `app_localizations*.dart` files next to the `.arb` files; commit them too), then `flutter test`. A few tests quote
   interface text word for word. If one fails on the string you changed, update the quoted text in that test.
5. **Without Flutter:** edit the `.arb` file in GitHub's web editor and open the pull request anyway. CI runs the
   tests, and the maintainer regenerates the Dart files. Say in the pull request that you did it this way.

In the pull request, say which language you speak natively and, for anything that is a matter of taste, why the new
wording is better. Keep it short: the layout tests render the main screens in every language in a small window and
fail when a text does not fit.

### Adding a new language

Open an **Interface translation** issue first, so two people do not translate the same language at once. Then:

1. Copy `app_en.arb` to `app_<code>.arb`, where `<code>` is the two-letter ISO 639-1 code. Set `"@@locale"` to that
   code and translate every value. The `"@key": { … }` blocks describe placeholders; they may stay as they are.
2. Add the language's own name to `uiLanguageNames` in `apps/desktop/lib/ui/language_picker.dart`. That is what puts
   it into the language picker.
3. Add the code to the language lists in `apps/desktop/test/` (`l10n_arb_test.dart`, `layout_overflow_test.dart`,
   `connection_test.dart`) and the expected texts in `locale_test.dart`.
4. Run `flutter pub get`, `dart format lib test`, `flutter analyze` and `flutter test`.
5. Update "Interface in four languages" in the README.

A pull request with only the `.arb` file is a fine start: the maintainer helps with steps 2 to 5. Right-to-left
languages have never been tried in this app, so open an issue before starting one.

### Reporting a language pair

Speed and quality are measured for Uzbek ↔ English and Russian only. The other pairs work, but nobody has measured
them. If you use another pair, the **Language pair report** issue form asks the few things worth knowing. Describe
what you heard; do not paste what was actually said in a real call.

## Before a large change

`IMPLEMENTATION_STATUS.md` lists what is not built and what is known to be weak. Open an issue and agree on the
approach before writing code for any of it: the audio engine exists twice (Swift on macOS, C++ on Windows) behind
one contract ([`docs/bridge-contract.md`](docs/bridge-contract.md)), and most features touch both.

## License

LiveBridge is under the [MIT License](LICENSE). By contributing you agree that your contribution is licensed under
the same terms.
