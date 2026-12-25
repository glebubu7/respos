# webOS IPK Installer (Android test)

Android test client for rooted LG webOS TVs with Telnet enabled on port 23.

## Current transport design
The app starts a temporary HTTP server on the phone. The TV downloads the selected IPK with `wget` over the local Wi-Fi network, then the app invokes the documented webOS developer install service:

`luna-send -i -f luna://com.webos.appInstallService/dev/install`

The app waits for an installation terminal response. Default TV address is 192.168.1.10; it is editable and saved.

## Build
Open this directory in Android Studio or run:
`gradle :app:assembleDebug`

APK: `app/build/outputs/apk/debug/app-debug.apk`

## Test requirements
- Phone and TV on the same Wi-Fi/LAN.
- Rooted TV with Telnet enabled on TCP 23.
- TV shell has `wget` and `luna-send`.
- Android app must be allowed to use the local network.

This is an early test build. Telnet prompt negotiation and firmware-specific command output can vary; inspect the in-app log if the TV does not return the expected installation status.
