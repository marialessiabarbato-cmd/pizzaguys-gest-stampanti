# Cloud online — installazione sulla VPS Hostinger

Stato al 17/12/2026: il Cloud (database, API e pannello SuperAdmin) è online su
**https://hubbi.wearedexin.com**, sulla stessa VPS Hostinger che ospita `dashboard-landing`.
L'app `dashboard-landing` non è stata modificata.

Procedura generica e alternative (VPS dedicata, Caddy incluso): [`deploy/vps/README.md`](../deploy/vps/README.md).
Variabili: [`VARIABILI-AMBIENTE.md`](VARIABILI-AMBIENTE.md).

## Com'è fatta

| Pezzo | Dove |
|-------|------|
| Progetto Docker | `pizzaguys-cloud`, file `/docker/pizzaguys-cloud/docker-compose.yml` (visibile anche nel Docker Manager di hPanel) |
| Container | `postgres` (PostgreSQL 16, volume `pizzaguys-cloud_pg_data`), `setup` (crea tabelle e dati iniziali, poi si ferma), `api` (porta 4000), `web` (pannello, porta 3000) |
| HTTPS | il Caddy già presente (`dashboard-landing-caddy-1`), che possiede le porte 80/443 |
| Rete | `api` e `web` sono collegati anche alla rete `dashboard-landing_default`, con i nomi `pizzaguys-api` e `pizzaguys-web` |
| DNS | record **A** `hubbi.wearedexin.com` → IP IPv4 della VPS |

Un solo dominio serve tutto, smistato dal Caddy:

- `https://hubbi.wearedexin.com/api/*` e `/health` → API (qui si collega l'app Windows: `CLOUD_API_URL=https://hubbi.wearedexin.com`)
- tutto il resto → pannello SuperAdmin (dal browser)

Blocco aggiunto **in fondo** al Caddyfile di dashboard-landing
(`/opt/landing-generator/produzione/vps/Caddyfile`, copia di sicurezza in `/root/Caddyfile.bak-2026-12-17`):

```caddy
hubbi.wearedexin.com {
	handle /api/* {
		reverse_proxy pizzaguys-api:4000
	}
	handle /health {
		reverse_proxy pizzaguys-api:4000
	}
	handle {
		reverse_proxy pizzaguys-web:3000
	}
}
```

## Cose da sapere

- **Il Docker Manager di hPanel non costruisce le immagini** dal codice (errore `No such image`).
  Build e avvio si fanno dalla Console web:
  `cd /docker/pizzaguys-cloud && docker compose build && docker compose up -d`
- **Segreti**: password del database, `JWT_SECRET` e password iniziale del SuperAdmin sono scritti
  solo nel `docker-compose.yml` sulla VPS, mai nel repository. Sono passati in chiaro nella chat di
  installazione: vanno cambiati prima di usare dati veri (vedi sotto).
- **Modificare il Caddyfile**: aggiungere o cambiare solo il proprio blocco, poi
  `docker exec dashboard-landing-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`
  e solo se è valido `... caddy reload ...`. Il file è montato come singolo file: modificarlo con
  `>>` o un editor che riscrive lo stesso file, non con `sed -i` (il container non vedrebbe la modifica).
- Il pannello ha l'indirizzo dell'API scritto dentro al momento della build
  (`NEXT_PUBLIC_CLOUD_API_URL`): se cambia il dominio va ricostruito `web`.

## Da fare

1. **Build da `main`.** Il compose sulla VPS costruisce dal ramo `claude/project-thread-fwotmm`.
   Dopo il merge sostituire `#claude/project-thread-fwotmm` con `#main` nelle tre righe `context:`
   e ricostruire:
   ```
   cd /docker/pizzaguys-cloud && sed -i 's/#claude\/project-thread-fwotmm/#main/' docker-compose.yml && docker compose build && docker compose up -d
   ```
2. **Cambiare la password del SuperAdmin** dal pannello.
3. **Cambiare `JWT_SECRET`** (nuovo valore con `openssl rand -hex 32` nel compose, poi `docker compose up -d`):
   invalida solo le sessioni aperte del pannello. La password del database si può lasciare: Postgres
   non è esposto fuori dalla VPS.
4. **Collegare l'app Windows**: nel pannello Sedi → Caserta → Rigenera token; sul PC cassa
   `CLOUD_API_URL=https://hubbi.wearedexin.com` in `edge.env`, riavviare l'app e, da Admin di sede,
   "Ricollega al Cloud" incollando il token.
5. **Backup giornaliero** del database (cron sulla VPS):
   ```
   docker compose -f /docker/pizzaguys-cloud/docker-compose.yml exec -T postgres pg_dump -U pizzaguys pizzaguys_cloud | gzip > /root/backup/pizzaguys-$(date +%F).sql.gz
   ```
6. **Email**: senza `RESEND_API_KEY` report e chiusure non partono davvero (finiscono in `/data/emails` nel container `api`).
