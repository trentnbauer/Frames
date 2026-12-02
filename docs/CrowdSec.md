# CrowdSec

Frames can work with a [CrowdSec](https://www.crowdsec.net/) Security Engine you already run. It does three things:

- **Blocks banned addresses.** Every request is checked against CrowdSec's bans; a banned visitor gets a short "Your address is blocked" answer and nothing else. The health check (`/api/health`) is never blocked.
- **Lets administrators see and manage the bans.** Settings → Server → Access → Security → *Blocked addresses* lists the bans in force, blocks an address or a range (for example `203.0.113.0/24`) for an hour up to 30 days, and unblocks.
- **Bans addresses that keep failing to sign in.** Five wrong passwords (account, emergency or the `AUTH_PASSWORD` shared password) or share-link PINs from one address within ten minutes ban it in CrowdSec for four hours.

## Setting it up

All of it is in **Settings → Server → Access → Security → Blocking · CrowdSec**. Changes apply at once.

1. **Local API address**: where Frames reaches CrowdSec, with no path, for example `http://crowdsec:8080` when both containers share a Docker network.
2. **Bouncer key**: run `cscli bouncers add frames` on the CrowdSec side and paste the key it prints. This is enough to block banned addresses and to list the bans.
3. **Machine ID and password** (optional): run `cscli machines add frames --auto -f -` and copy the `login` and `password` it prints. Without them the list is read-only and failed sign-ins are not reported.
4. Press **Test** to check the address and both credentials, then switch on **Block addresses CrowdSec has banned**.

Both secrets are write-only: Frames never shows them again, and they are carried in the [env file](Env-file) export like the other server settings.

### Behind a reverse proxy or the tunnel

Frames must see each visitor's own address, so set `TRUST_PROXY=true` when it sits behind a reverse proxy or Cloudflare tunnel. Without it every visitor seems to come from the proxy. Frames never reports an address on your own network (10.x, 172.16–31.x, 192.168.x, loopback and the like) as a failed sign-in, so a missing `TRUST_PROXY` can never ban the proxy and lock everyone out; it does mean failed sign-ins are not reported at all until it is set.

## When CrowdSec cannot be reached

**Let people in** (the default) skips the check until CrowdSec answers again. **Block everyone** refuses every visitor while CrowdSec is down, except addresses on your own network, so you can still get in from home to fix it. Each answer from CrowdSec is remembered for five seconds; a request waits at most one second for it.

## Getting back in

Frames will not let an administrator block the address they are using. If you are locked out anyway (a ban from another bouncer or scenario, or **Block everyone** while CrowdSec is down and you are away from home), either remove the ban on the CrowdSec side (`cscli decisions delete --ip <address>`), or start Frames with `CROWDSEC_DISABLE=true`, which switches blocking and reporting off whatever the settings say. Remove it and restart once you have fixed things.

## What the list shows

The bans Frames adds appear with origin `cscli` (manual) or `crowdsec` (failed sign-ins, scenario `frames/failed-sign-in`), next to the bans your other scenarios make. Bans from CrowdSec's community blocklists (origin `CAPI` or `lists`) are enforced but only counted, not listed: there can be tens of thousands. Only `ban` decisions block; other kinds such as `captcha` are listed but not enforced by Frames.

## Limits

- Tested against a stand-in for the CrowdSec Local API that answers as its documentation describes, not yet against a real CrowdSec.
- Frames checks addresses one at a time; it does not pull CrowdSec's whole decision stream.
- Failed sign-ins are counted in memory, so a restart starts the count again.
