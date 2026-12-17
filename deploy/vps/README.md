# Cloud Pizza Guys su VPS (Docker)

> Installazione attuale (Hostinger, `hubbi.wearedexin.com`, Caddy condiviso con dashboard-landing):
> [`doc/CLOUD-ONLINE.md`](../../doc/CLOUD-ONLINE.md).

Pubblica sulla VPS (es. Hostinger) i tre pezzi del Cloud, ognuno nel suo container:

| Servizio | Cosa fa | Dove ascolta |
|----------|---------|--------------|
| `postgres` | database del Cloud | solo rete interna Docker |
| `api` | Cloud API (sincronizzazione con l'Edge in cassa) | `127.0.0.1:4000` |
| `web` | pannello SuperAdmin | `127.0.0.1:3000` |

Le altre app già presenti sulla VPS (es. il container PHP) non vengono toccate.
API e pannello sono raggiungibili da internet solo attraverso un reverse proxy HTTPS.

## 1. Prima di iniziare

- Accesso SSH alla VPS e Docker con il plugin `docker compose` (`docker compose version`).
- Due sottodomini con un record **A** verso l'IP della VPS, per esempio
  `api.tuodominio.it` (API) e `admin.tuodominio.it` (pannello).
- Almeno 1 GB di RAM libera per la prima build delle immagini.

## 2. Scaricare il codice e configurare

```bash
cd /opt
git clone https://github.com/marialessiabarbato-cmd/pizzaguys-gest-stampanti.git pizzaguys
cd pizzaguys/deploy/vps
cp .env.example .env
nano .env
```

In `.env` compila `API_DOMAIN`, `WEB_DOMAIN` e tre segreti diversi, generati con
`openssl rand -base64 48`: `POSTGRES_PASSWORD`, `JWT_SECRET`, `SEED_ADMIN_PASSWORD`.
Se le porte 4000 o 3000 sono già usate sulla VPS, cambia `API_HOST_PORT` / `WEB_HOST_PORT`.
Il file `.env` resta solo sulla VPS: non va mai caricato nel repository.

## 3. Creare il database (una volta sola)

```bash
docker compose --profile setup run --rm setup
```

Crea le tabelle, il SuperAdmin (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`) e il menu iniziale.

## 4. Avviare

```bash
docker compose up -d --build
curl http://127.0.0.1:4000/health      # → {"ok":true,...}
```

## 5. Collegare i domini (HTTPS)

Scegli **una** delle due strade.

**A. C'è già un reverse proxy sulla VPS** (Nginx, Traefik, il proxy del pannello Hostinger...):
aggiungi due host che inoltrano a `http://127.0.0.1:4000` (API) e `http://127.0.0.1:3000` (pannello),
con certificato Let's Encrypt. Esempio Nginx:

```nginx
server {
    server_name api.tuodominio.it;
    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

(stesso blocco per `admin.tuodominio.it` → `127.0.0.1:3000`, poi `certbot --nginx`).

**A2. Il proxy è un Caddy in un container** (es. `dashboard-landing-caddy-1`): un container non
vede `127.0.0.1` della VPS, quindi colleghiamo API e pannello alla rete Docker del Caddy.
Imposta `PROXY_NETWORK` in `.env` (es. `dashboard-landing_default`), avvia con

```bash
docker compose -f docker-compose.yml -f docker-compose.proxy-esistente.yml up -d --build
```

e aggiungi al Caddyfile di quel Caddy:

```caddy
api.tuodominio.it {
	reverse_proxy pizzaguys-api:4000
}

admin.tuodominio.it {
	reverse_proxy pizzaguys-web:3000
}
```

poi ricarica Caddy: `docker exec <container-caddy> caddy reload --config /etc/caddy/Caddyfile`.

**B. Le porte 80 e 443 sono libere**: usa il Caddy incluso, che prende da solo i certificati.

```bash
docker compose --profile caddy up -d
```

Verifica da un browser: `https://api.tuodominio.it/health` e `https://admin.tuodominio.it`.

## 6. Collegare la cassa

1. Entra nel pannello come SuperAdmin, crea la sede e copia il suo token.
2. Sul PC Windows, in `edge.env`: `CLOUD_API_URL=https://api.tuodominio.it`.
3. Riavvia l'app e inserisci il token della sede.

## Aggiornare

```bash
cd /opt/pizzaguys && git pull
cd deploy/vps && docker compose up -d --build
```

Se un aggiornamento cambia lo schema del database, rilancia anche il passo 3
(`drizzle-kit push` applica solo le differenze; i seed non duplicano i dati già presenti).

## Backup

Il database vive nel volume Docker `pizzaguys-cloud_pg_data`. Backup giornaliero consigliato (cron):

```bash
docker compose -f /opt/pizzaguys/deploy/vps/docker-compose.yml exec -T postgres \
  pg_dump -U pizzaguys pizzaguys_cloud | gzip > /root/backup/pizzaguys-$(date +%F).sql.gz
```

Variabili disponibili: [`doc/VARIABILI-AMBIENTE.md`](../../doc/VARIABILI-AMBIENTE.md).
