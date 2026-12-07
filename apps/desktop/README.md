# LiveBridge desktop app

From `apps/desktop`, install dependencies, then analyze and test the Flutter app.

```sh
flutter pub get
flutter analyze
flutter test
dart format lib test
```

The formatter uses the 120-column width in [`analysis_options.yaml`](analysis_options.yaml).
Interface strings live in [`lib/l10n/`](lib/l10n/) as `.arb` files.

For an offline-provider session, start the gateway in `PROVIDER_MODE=fake` using the
[local gateway instructions](../../CONTRIBUTING.md#running-the-app-without-keys).
In the app, choose **I have my own API keys**, then **Own gateway**, and enter the
local address and gateway token. The root [contribution guide](../../CONTRIBUTING.md)
covers platform setup, translation, and native tests.
