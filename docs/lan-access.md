# Using Fenhao from a phone

The server binds to `127.0.0.1` by default, so only the machine it runs on can reach it. To
open it from a phone or another computer on the same network, bind it to the network, which
**requires a passcode**: the server refuses to start otherwise. Exposing a whole ledger to a
network has to be a decision, and one that comes with a lock. See [`SECURITY.md`](../SECURITY.md).

## Steps

1. **Set a passcode**, at least 8 characters (or set the `LEDGER_PASSCODE` environment
   variable, which takes precedence):

   ```bash
   npm run passcode        # from app/; asks twice, stores only a scrypt hash (mode 600)
   ```

   It goes to `$LEDGER_HOME/.passcode` (`app/data/.passcode` with `LEDGER_HOME` unset). A
   passcode written into that file by hand is replaced by its hash when the server starts.
   Changing the passcode (again with `npm run passcode`, or on the 設定 page) signs out every
   other device; 設定 → 登出所有裝置 signs out every device without changing it, which is
   what to do if a phone is lost.

2. **Start in network mode** (from `app/`):

   ```bash
   HOST=0.0.0.0 npm start
   ```

   Without a passcode this exits with an explanation. The startup banner prints the
   addresses it can be reached at.

3. **Allow incoming connections** if your OS firewall asks.

4. **Open it on the phone**, on the same Wi-Fi: `http://<machine-name>.local:4321`. The
   `.local` name survives DHCP changes; an IP address works too. Both are on the server's
   Host allow-list automatically. A name the server can't know about (a DNS alias, a reverse
   proxy) has to be added with `FENHAO_ALLOWED_HOSTS`.

5. **Enter the passcode.** The session cookie lasts 30 days. It is `SameSite=Strict`: opening
   a link to the ledger from another site (a chat, an e-mail) shows the login page once.

6. Optionally add it to the home screen (Safari: Share → Add to Home Screen; Chrome: Install
   app). It opens full screen with its own icon. 快速記帳 (`/quick`, in the navigation, and on
   Android a long-press shortcut on the icon) is the one-hand entry page. Over plain HTTP the browser does not run the service
   worker, so there is no offline page; nothing else changes, and ledger pages are never
   cached on the phone in any mode.

## Limits of plain LAN mode

1. **Same network only.** Away from home it is unreachable.
2. **HTTP, not HTTPS.** The passcode crosses the LAN in clear text. On a home network with
   WPA2/3 the risk is low; **don't use this mode on café, hotel or office networks.**
3. **The machine has to be awake and the server running.** `contrib/macos/` has a launchd
   template that starts it at login and restarts it if it exits.

## Away from home: a private overlay network, not the internet

With Tailscale Serve, an iPhone or Android browser can reach Fenhao over HTTPS through
your private network without opening a router port. Set a Fenhao passcode first. Keep the
host computer awake, connected and running Fenhao while entering transactions remotely.
Keep the server bound to `127.0.0.1` and let the proxy connect to it locally. This is why
the passcode, once set, is required **even from localhost**: behind a local proxy every
request arrives from localhost, so a localhost exception would hand the ledger to anyone
who can reach the proxy. Add the proxy's host name to `FENHAO_ALLOWED_HOSTS`.

This setup has not been tested end to end by the project; check `tailscale serve --help`
for the current syntax.

**Do not expose Fenhao to the public internet.** It is a single-user tool without accounts,
rate limiting beyond the login delay, or audit features suited to that exposure.

## Every request is logged

`$LEDGER_HOME/access.log` gets one line per request, with the client IP, so "has anyone else
looked at this" has an answer:

```
2026-08-06T11:23:56.881Z 192.0.2.10 GET / -> 需要通行碼
2026-08-06T11:23:56.941Z 192.0.2.10 LOGIN FAILED
2026-08-06T11:23:56.953Z 192.0.2.10 LOGIN ok
```

After five failed logins each attempt is delayed by one more second, up to ten.
