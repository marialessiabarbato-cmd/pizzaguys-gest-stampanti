#!/usr/bin/env bash
# Doppio clic (o ./scripts/avvia-test-casa.command): prepara tutto per i test con la stampante ST30
# e avvia l'ambiente di sviluppo. NON cancella dati (niente --reset-edge).
#
#   1. Docker acceso (lo avvia se serve)
#   2. alias di rete sull'adattatore Ethernet USB attivo (chiede la password del Mac) e prova di
#      connessione alla stampante
#   3. ricompila il pacchetto di stampa (ticket comanda/annullo)
#   4. avvia Cloud, Edge, cassa e palmare (scripts/dev-up.sh --log)
#   5. a servizi pronti: porta le stampanti che puntano a 127.0.0.1 sulla ST30, stampa una prova
#      sulla Cucina e apre la cassa nel browser
#
# Variabili (opzionali):  PRINTER_IP (192.168.123.100)  PRINTER_PORT (9100)  MAC_ALIAS_IP (192.168.123.50)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.local/bin:$HOME/.docker/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

PRINTER_IP="${PRINTER_IP:-192.168.123.100}"
PRINTER_PORT="${PRINTER_PORT:-9100}"
MAC_ALIAS_IP="${MAC_ALIAS_IP:-192.168.123.50}"
EDGE_PORT="${EDGE_API_PORT:-4100}"
CLOUD_PORT="${CLOUD_API_PORT:-4000}"
if [[ -f .env ]]; then
  set -a; source .env; set +a
  EDGE_PORT="${EDGE_API_PORT:-4100}"
  CLOUD_PORT="${CLOUD_API_PORT:-4000}"
fi
mkdir -p tmp
LOG="$ROOT/tmp/avvia-test.log"
: >"$LOG"

step() { printf '\n\033[1;34m▸ %s\033[0m\n' "$1"; }
ok()   { printf '  \033[32m✓ %s\033[0m\n' "$1"; }
warn() { printf '  \033[33m! %s\033[0m\n' "$1"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; echo "Premi Invio per chiudere."; read -r _; exit 1; }

# ── 1. Docker ────────────────────────────────────────────────────────────────
step "Docker"
if ! docker info >/dev/null 2>&1; then
  warn "Docker non è acceso: lo avvio…"
  open -a Docker 2>/dev/null || die "Docker Desktop non trovato: installalo o avvialo a mano."
  for _ in $(seq 1 60); do
    docker info >/dev/null 2>&1 && break
    sleep 2
  done
  docker info >/dev/null 2>&1 || die "Docker non risponde dopo 2 minuti. Aprilo a mano e rilancia."
fi
ok "Docker attivo"

# ── 2. Rete della stampante ──────────────────────────────────────────────────
step "Rete stampante ($PRINTER_IP:$PRINTER_PORT)"
# Adattatori Ethernet USB (nomi diversi a seconda del modello: "USB 10/100 LAN", "USB 10/100/1000 LAN"…):
# l'alias va sull'adattatore ATTIVO, quello con il cavo collegato.
DEVS=$(networksetup -listallhardwareports 2>/dev/null | awk '/Hardware Port: .*(USB|Ethernet|LAN)/ {f=1; next} /Hardware Port:/ {f=0} f && /Device:/ {print $2}')
ACTIVE_DEVS=""
for d in $DEVS; do
  if ifconfig "$d" 2>/dev/null | grep -q "status: active"; then ACTIVE_DEVS="$ACTIVE_DEVS $d"; fi
done
if [[ -z "${ACTIVE_DEVS// /}" ]]; then
  warn "Nessun adattatore Ethernet attivo trovato: controlla che sia collegato e con il cavo inserito."
  warn "Adattatori visti: ${DEVS:-nessuno}"
else
  for DEV in $ACTIVE_DEVS; do
    ok "Adattatore attivo: $DEV"
    if ifconfig "$DEV" 2>/dev/null | grep -q "inet $MAC_ALIAS_IP "; then
      ok "Alias $MAC_ALIAS_IP già presente su $DEV"
    else
      echo "  Imposto l'alias di rete su $DEV (serve la password del Mac)…"
      if sudo ifconfig "$DEV" alias "$MAC_ALIAS_IP" 255.255.255.0; then
        ok "Alias $MAC_ALIAS_IP impostato su $DEV"
      else
        warn "Alias non impostato su $DEV (password errata?)."
      fi
    fi
  done
fi
PRINTER_OK=0
for _ in 1 2 3; do
  if nc -z -G 3 "$PRINTER_IP" "$PRINTER_PORT" >/dev/null 2>&1; then PRINTER_OK=1; break; fi
  sleep 1
done
if [[ $PRINTER_OK -eq 1 ]]; then
  ok "Stampante raggiungibile"
else
  warn "La stampante NON risponde su $PRINTER_IP:$PRINTER_PORT."
  warn "Controlla: accesa, cavo di rete nell'adattatore, carta, IP corretto (autotest: tieni FEED all'accensione)."
  warn "L'ambiente parte lo stesso; le stampe resteranno in coda finché non risponde."
fi

# ── 3. Pacchetto di stampa ───────────────────────────────────────────────────
step "Pacchetto di stampa (ticket)"
if [[ -d node_modules ]]; then
  if pnpm --filter @pizzaguys/escpos build >>"$LOG" 2>&1; then
    ok "Compilato"
  else
    warn "Compilazione non riuscita: vedi tmp/avvia-test.log (si procede con la versione esistente)"
  fi
else
  ok "Prima installazione: ci pensa dev-up.sh"
fi

# ── 5. In background: stampanti sulla ST30 + apertura cassa ──────────────────
(
  for _ in $(seq 1 120); do
    if curl -sf "localhost:$EDGE_PORT/health" >/dev/null && curl -sf "localhost:$CLOUD_PORT/health" >/dev/null; then
      sleep 6 # lascia finire il provisioning iniziale
      PRINTER_IP="$PRINTER_IP" PRINTER_PORT="$PRINTER_PORT" EDGE="http://localhost:$EDGE_PORT" \
        python3 - >>"$LOG" 2>&1 <<'PY'
import json, os, urllib.request

EDGE = os.environ["EDGE"]
HOST = os.environ["PRINTER_IP"]
PORT = int(os.environ["PRINTER_PORT"])


def call(method, path, body=None, token=None):
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(EDGE + path, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


printers = call("GET", "/api/printers")
todo = [p for p in printers if p["host"] in ("127.0.0.1", "localhost")]
if not todo:
    print("Stampanti già configurate:", ", ".join(f'{p["name"]}@{p["host"]}' for p in printers))
else:
    session = call("POST", "/api/staff/verify-pin", {"pin": "5678"})
    for p in todo:
        call("PATCH", f'/api/printers/{p["id"]}', {"host": HOST, "port": PORT}, session["token"])
        print(f'Stampante {p["name"]}: {p["host"]} -> {HOST}:{PORT}')
    try:
        res = call("POST", "/api/printers/printer-cucina/test", {})
        print("Stampa di prova Cucina:", res)
    except Exception as e:  # noqa: BLE001
        print("Stampa di prova non riuscita:", e)
PY
      osascript -e 'display notification "Ambiente pronto: cassa su localhost:5173" with title "Pizza Guys test"' 2>/dev/null || true
      open "http://localhost:5173" 2>/dev/null || true
      exit 0
    fi
    sleep 2
  done
  echo "Servizi non pronti dopo 4 minuti" >>"$LOG"
) &

# ── 4. Ambiente ──────────────────────────────────────────────────────────────
step "Avvio ambiente (Ctrl-C per fermare)"
cat <<EOF
  Cassa      http://localhost:5173   PIN 5678 (apre la cassa)
  Palmare    http://localhost:5174   PIN 1234
  Dettagli   tmp/avvia-test.log (stampanti), tmp/dev-up.log (provisioning)

EOF
exec ./scripts/dev-up.sh --log
