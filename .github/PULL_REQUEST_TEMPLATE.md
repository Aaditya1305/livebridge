## What changed and why

<!-- One or two sentences. If it settles an issue, write "Closes #123". -->

## How it was checked

<!-- The commands you ran and their last line, or what you did by hand in the app.
     Say plainly what you did not check: that is useful to know, not a flaw. -->

- [ ] `npm run typecheck && npm test` (gateway, protocol)
- [ ] `flutter analyze && flutter test` in `apps/desktop` (app)
- [ ] `dart format lib test` in `apps/desktop` changed nothing
- [ ] Native host tests: `swift test`, or the C++ core's `ctest` / `tests/run.sh`
- [ ] Not needed: only documentation or translation text changed

## Not checked

<!-- For example: "Windows only, not tried on macOS", "translation edited in the web editor, Dart files not regenerated". -->
