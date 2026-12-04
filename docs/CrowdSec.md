# CrowdSec

Frames can work with a [CrowdSec](https://www.crowdsec.net/) Security Engine you already run. It can:

- **Block banned addresses.** Frames reads CrowdSec's bans (all of them once, then every ten seconds only what changed) and refuses every request from a banned address with a short "Your address is blocked" answer. Bans on whole ranges and CrowdSec's community blocklists are enforced too. The health check (`/api/health`) is never blocked.
- **Block them at Cloudflare as well**, so a banned visitor is turned away at Cloudflare's edge and never reaches the tunnel or your server. This is what keeps a flood off the server: Frames can only refuse a request once it has arrived.
- **Ask for a captcha.** A `captcha` decision shows that visitor the bot check (Cloudflare Turnstile) instead of blocking them.
- **Check each request with CrowdSec's AppSec component**, its web application firewall.
- **Write an access log CrowdSec can read**, so CrowdSec's own web scenarios (scanners, crawlers, known exploits) can ban visitors.
- **Ban addresses that misbehave**: repeated failed sign-ins, floods, scanners and guessed share links (see below).
- **Let administrators see and manage the bans.** Settings → Server → Access → Security → *Blocked addresses* lists the bans in force, blocks an address or a range (for example `203.0.113.0/24`) for an hour up to 30 days, and unblocks.

## Setting it up

All of it is in **Settings → Server → Access → Security → Blocking · CrowdSec**. Changes apply at once.

1. **Local API address**: where Frames reaches CrowdSec, with no path, for example `http://crowdsec:8080` when both containers share a Docker network.
2. **Bouncer key**: run `cscli bouncers add frames` on the CrowdSec side and paste the key it prints. This is enough to block banned addresses and to list the bans.
3. **Machine ID and password** (optional): run `cscli machines add frames --auto -f -` and copy the `login` and `password` it prints. Without them the list is read-only and nothing is reported to CrowdSec.
4. Press **Test** to check the address and both credentials, then switch on **Block addresses CrowdSec has banned**.

Both secrets are write-only: Frames never shows them again, and they are carried in the [env file](Env-file) export like the other server settings.

### Behind a reverse proxy or the tunnel

Frames must see each visitor's own address, so set `TRUST_PROXY=true` when it sits behind a reverse proxy or Cloudflare tunnel. Without it every visitor seems to come from the proxy. Frames never reports an address on your own network (10.x, 172.16–31.x, 192.168.x, loopback and the like), so a missing `TRUST_PROXY` can never ban the proxy and lock everyone out; it does mean nothing is reported at all until it is set.

## Banning addresses that misbehave

With **Ban addresses that misbehave** on (it needs the machine ID and password), Frames adds a ban in CrowdSec when one address does any of these:

| What | How many | Within | Banned for | Scenario |
|---|---|---|---|---|
| Wrong passwords (account, emergency or `AUTH_PASSWORD`), two-factor codes or share-link PINs | 5 | 10 minutes | 4 hours | `frames/failed-sign-in` |
| Share-link addresses that do not exist (real ones cannot be guessed) | 10 | 10 minutes | 4 hours | `frames/share-guess` |
| Requests refused by the per-visitor ceiling of 6000 a minute | 100 | 10 minutes | 4 hours | `frames/flood` |
| Requests for things scanners look for and Frames never serves (`/wp-login.php`, `/.env`, `/.git/`, `*.php` and the like) | 3 | 10 minutes | 1 day | `frames/probe` |

The counts are kept in memory, so a restart starts them again.

## Blocking at Cloudflare

Needs the [Cloudflare tunnel](Cloudflare-tunnel) set up with an account ID and API token (in Settings or from the environment variables). Add two permissions to that token: **Account → Account Filter Lists → Edit** and **Zone → Zone WAF → Edit**. Then switch on **Also block them at Cloudflare**.

Frames then keeps:

- one Cloudflare **IP list** named `frames_crowdsec`, holding the addresses and ranges CrowdSec has banned, updated within about ten seconds of a change; and
- one **custom firewall rule**, *Frames: block CrowdSec bans* (`ip.src in $frames_crowdsec`, action Block), in each domain the tunnel serves. It is added after your own rules, which are left alone.

Cloudflare's free plan allows one list of 10,000 entries, so the community blocklists are left out (Frames still enforces them itself) and anything past 10,000 is not sent; the settings page says how many. Cloudflare cannot hold a range wider than /8 (IPv4) or /12 (IPv6); Frames still enforces those. Switching it off empties the list; the rule stays, matching nothing. Edits made to the list in Cloudflare are replaced at the next change.

## Captcha decisions

CrowdSec can decide `captcha` instead of `ban`. Frames then asks that visitor to pass the bot check before going on, and remembers for 12 hours that they did. A signed-in person is not asked. This needs the bot check set up (Settings → Server → Access → Security → *Bot check · Cloudflare Turnstile*, switched on with both keys); which pages that switch guards does not matter. Until it is set up, a captcha decision lets the visitor in. Like the bot check itself, nothing is asked in the first five minutes after Frames starts.

## AppSec

CrowdSec's [AppSec component](https://docs.crowdsec.net/docs/next/appsec/intro) is a web application firewall with rules for known exploits ("virtual patching"). To use it, enable it on the CrowdSec side (install the `crowdsecurity/appsec-virtual-patching` collection and an `appsec` acquisition listening on, for example, `0.0.0.0:7422`), then enter that address under **AppSec address**, for example `http://crowdsec:7422`. It uses the same bouncer key.

Each request (apart from static files and the health check) is then sent to AppSec before Frames answers it: the method, address, headers and a JSON body of up to 256 KB. Uploads are not sent, and neither are the sign-in headers (`Cookie`, `Authorization`, Cloudflare Access's token). A `ban` answer blocks the request, a `captcha` answer is handled as above. Addresses on your own network are not checked. If AppSec does not answer within a second, or refuses the bouncer key, the request goes through and the server log says why (at most every ten minutes). Each request waits for AppSec, so keep it close to Frames (the same Docker network).

## The access log

With **Write an access log for CrowdSec** on, Frames writes one line per request (except the health check) to standard output, which is the container's log, in nginx's *combined* format:

```
203.0.113.5 - - [04/Dec/2026:09:05:07 +0000] "GET /wp-login.php HTTP/1.1" 404 12 "-" "curl/8"
```

It is not written to Frames' own log file. Share-link and slide tokens are replaced by `-`, and the query is left out of every request Frames answered (sign-in codes travel there); a query on an address Frames does not have is kept, since that is where probes put their payload. Quotes and unusual characters are written as `\xNN`, as nginx does, so a visitor cannot forge a line.

On the CrowdSec side, install the nginx collection (`cscli collections install crowdsecurity/nginx`, which brings the generic web scenarios) and add an acquisition for the Frames container:

```yaml
source: docker
container_name:
  - frames
labels:
  type: nginx
```

Frames' other log lines in the same output are ignored by the nginx parser.

## When CrowdSec cannot be reached

Frames keeps enforcing the bans it last read. If they could not be read for a minute:

- **Let people in** (the default) goes on with the bans it last read, and lets everyone else in. If no bans have been read since Frames started, everyone is let in.
- **Block everyone** refuses every visitor, except addresses on your own network, so you can still get in from home to fix it.

On the first request after a start, Frames waits at most a second for the bans.

## Getting back in

Frames will not let an administrator block the address they are using. If you are locked out anyway (a ban from another bouncer or scenario, **Block everyone** while CrowdSec is down and you are away from home, or a ban held at Cloudflare), either remove the ban on the CrowdSec side (`cscli decisions delete --ip <address>`; Frames and Cloudflare follow within seconds), or start Frames with `CROWDSEC_DISABLE=true`, which switches blocking, reporting, AppSec and the access log off whatever the settings say, and empties the Cloudflare list. Remove it and restart once you have fixed things. If Frames itself cannot run, delete the *Frames: block CrowdSec bans* rule in the Cloudflare dashboard (Security → WAF → Custom rules).

## What the list shows

The bans Frames adds appear with origin `cscli` (manual) or `crowdsec` (scenarios `frames/…`, above), next to the bans your other scenarios make. Bans from CrowdSec's community blocklists (origin `CAPI` or `lists`) are enforced but only counted, not listed: there can be tens of thousands. `ban` decisions block and `captcha` decisions ask for the bot check; other kinds are listed but not enforced.

## Limits

- Tested against stand-ins for the CrowdSec Local API, AppSec and the Cloudflare API that answer as their documentation describes, not yet against the real services.
- Counts of failed sign-ins and the like are kept in memory, so a restart starts them again.
- The Cloudflare list is limited to 10,000 entries on the free plan.
