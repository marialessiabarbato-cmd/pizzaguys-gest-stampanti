# Prossimi step — checklist di validazione e todo

> Da rivedere insieme. Aggiornato: **1 dicembre 2026** — `main` + `fix-16ott` (fix dei test in loco, [`PIANO-FIX-16-10.md`](PIANO-FIX-16-10.md)) + `feat/desktop-windows` (app Windows, piano rete R1–R4 e R7, palmare compatto). Cronologia del fatto: [`HANDOFF.md`](HANDOFF.md).
> Rete, stampanti, dispositivi e continuità hanno un piano a parte (fasi R1–R7): fatto R1, R2, R3, R4 (parte locale), R7; restano R4 remoto (il Cloud è online dal 17/12 su `hubbi.wearedexin.com`, vedi [`CLOUD-ONLINE.md`](CLOUD-ONLINE.md)), R5 (device di riserva), R6 (RT).
> Legenda priorità: **P0** prima del pilota · **P1** consigliato per il pilota · **P2** dopo il pilota / Fase 7.

---

## 0. Branch `fix-test-3-novembre` (dicembre 2026)

Fatto: split analitico con selezione multipla a schermo intero, scontrino "quota conto alla romana n/N", **incasso "da verificare" dopo timeout RT** e **annullo con PIN responsabile + motivo + n. annullo RT** — dettaglio in [`ANNULLO-SCONTRINO-RT.md`](ANNULLO-SCONTRINO-RT.md).
Da fare:
- ☐ Prova in cassa del flusso "da verificare" (finestra responsabile) e dell'annullo con PIN.
- ☐ Comando SF20 di annullo/reso e formato risposta di `0/3/` (Micrelec/A.P.esse o traffico Zucchetti); poi abilitare `voidReceipt` sull'RT. Test reale solo a locale chiuso, mai Z da HuBbì.
- ☐ Formula dello scontrino alla romana da confermare con il commercialista.

---

## 1. Checklist di validazione (decisioni e verifiche da confermare)

### Formati di stampa — scostamenti dalla specifica v2.0

| # | Punto | Specifica originale | Oggi | Decisione |
|---|-------|--------------------|------|-----------|
| V1 | Sezioni portata in comanda | Linea `SEGUE → [N]` | `-- ORA --` / `-- SEGUE >1 (in attesa) --` | ☐ confermare con cucina |
| V2 | Ticket di chiamata | `=== CHIAMA PORTATA [X] ===` | `=== MARCIA SEGUE >n ===` (nomi del palmare) | ☐ confermare con cucina |
| V3 | Intestazione preconto | Doppia dimensione | Dimensione normale (in doppia va a capo) | ✅ deciso 1/10 |
| V4 | Ticket dolci (X DOLCE) | `*** SERVIZIO DOLCI TAVOLO [ID] ***` | Comanda normale con operatore "X DOLCE" | ☐ implementare? (T5) |
| V5 | Annullo | `--- ANNULLO ---` invertito | `=== ANNULLO PIATTO ===` invertito | ☐ va bene così? |
| V6 | Attesa delle portate (HOLD) | — | **Ora** parte subito; **Segue >1 / >2 / Dolce** sempre in attesa fino a Marcia/Chiama; niente interruttore manuale | ✅ deciso 6/10 |

### Verifiche sulla stampante reale (ST30) — `CHECKLIST-TEST-MANUALI.md` sezione S

- [x] S1 test stampa e taglio · S2 accenti/euro · S3 varianti + nota · S4 Ora/Segue · S5 Marcia · S6 preconto
- [ ] S7 layout copia non fiscale scontrino
- [ ] S8 annullo (testo in negativo leggibile sulla ST30?)
- [ ] S9 stampante spenta durante comanda e incasso
- [ ] S10 X DOLCE · S11 lista prenotazioni

### Configurazione e contenuti

- [ ] **Allergeni** del menu "Travelling Kitchen": bozza dedotta dagli ingredienti → validare con cucina/titolare (obbligo Reg. UE 1169/2011)
- [ ] **Smistamento reparti**: oggi tutte le categorie vanno in Pizzeria → definire quali categorie vanno a Cucina / Bar / Chef
- [ ] **Copia non fiscale** (`RECEIPT_COPY_PRINT`): solo per i test o anche in produzione finché il fiscale è mock?
- [ ] **Stampanti del pilota**: quante, quali modelli, IP previsti (piano rete FASE-6 usa `192.168.10.x`)
- [x] **Repository**: tutto unito in `main` di `marialessiabarbato-cmd/pizzaguys-gest-stampanti` (14/10)
- [x] **PIN responsabile sullo storno**: fatto con F4 (16/10), lo storno di un piatto inviato chiede il PIN del responsabile
- [ ] **X DOLCE**: resta un meccanismo separato (i dolci differiti aspettano "X DOLCE" anche in Ora) — confermare con la cucina

---

## 2. Todo list consigliata

### P0 — prima del pilota

| # | Attività | Perché | Stima |
|---|----------|--------|-------|
| T1 | ✅ ~~**Avviso in cassa/palmare se una stampa fallisce**~~ — fatto 3/10: finestra bloccante sul palmare, banner rosso in cassa (evento `PRINT_FAILED`) | Oggi un errore di stampa della comanda non viene mostrato: il piatto risulta "spedito" ma in cucina non arriva nulla | 0,5–1 g |
| T2 | ✅ ~~**Modifica IP/porta stampanti dalla Main Station**~~ — fatto 3/10: pagina Stampanti con IP/porta, Applica a tutte, Attiva/Disattiva, validazione IP | Oggi solo via API (`PATCH /api/printers/:id`); la pagina Stampanti li mostra soltanto | 0,5 g |
| T3 | ✅ ~~**Marcia e dolci rispettano lo smistamento reparti**~~ — fatto 3/10: marcia e dolci smistati per categoria come la comanda | `call-course.ts` e `release-dessert` mandano sempre in Pizzeria, ignorando il routing delle categorie | 0,5 g |
| T4 | ⏸ **ON HOLD** (serve il mini PC) — **Fix `install-caserta.sh`** | Su un mini PC nuovo la copia di `edge.env` fallisce (`/etc/pizzaguys` viene creata dopo); inoltre copia l'example sopra `/etc/pizzaguys/edge.env`, quindi `CLOUD_API_URL` passato allo script viene ignorato e ogni reinstallazione sovrascrive la configurazione | 0,25 g |
| T5 | ⏸ **ON HOLD** (decisione cucina) — Configurare smistamento reparti Caserta (dopo decisione) | Comande al reparto giusto | 0,25 g |
| T6 | ⏸ **ON HOLD** (conferma cucina/titolare) — Validare allergeni e aggiornare `seed-menu-data.ts` / Cloud Admin | Obbligo normativo | dipende dal cliente |
| T26 | ✅ ~~**`JWT_SECRET` obbligatoria in produzione**~~ — fatto 14/10: con `NODE_ENV=production` il Cloud non parte se `JWT_SECRET` manca, è un default noto o è sotto i 32 caratteri (in sviluppo solo avviso); il seed avvisa se usa la `SEED_ADMIN_PASSWORD` di default. Test: `apps/cloud-api/src/lib/jwt-secret.test.ts` | Con il default chiunque abbia letto il codice può firmare token di accesso al Cloud ([`VARIABILI-AMBIENTE.md`](VARIABILI-AMBIENTE.md)) | 0,25 g |
| T19 | ✅ ~~**Stato operativo dell'Edge salvato su disco**~~ — fatto 3/10: salvataggio automatico su SQLite (`runtime_state`) e ripristino all'avvio; blocchi rilasciati, token sconto scartati, avviso in cassa. Test: 7 unitari + `scripts/smoke-restart.py` (riavvio pulito e forzato) | Solo in memoria: ordini aperti, ticket KDS, stato/lock tavoli, split, richieste di pagamento (`runtime.ts`) e **incassi del turno** (`shift-ledger.ts`). Dopo un riavvio dell'Edge i tavoli aperti spariscono e il turno risulta ancora aperto ma con incassi azzerati (chiusura turno errata). Il turno in sé e lo storico vendite sono già su SQLite. Non dipende dall'apertura turno. Emerso nei test del 3/10 | 2–3 g |

### P1 — consigliato per il pilota

| # | Attività | Perché | Stima |
|---|----------|--------|-------|
| T7 | Intestazione dedicata ticket dolci (se confermato V4) | Allineamento a specifica | 0,25 g |
| T8 | ✅ ~~A capo ordinato per nomi/note lunghi (48 colonne, rientro sotto il piatto)~~ — fatto 20/10 (branch `fix-16ott`): a capo per parole con rientro sotto il testo | Oggi va a capo la stampante, senza rientro | 0,5 g |
| T9 | ✅ ~~Test dei flussi critici (comanda → stampa → incasso → chiusura)~~ — fatto 3/11: `services/edge-api/src/flows.test.ts` avvia l'Edge completo con una stampante di rete simulata, senza Cloud né server; gira in CI con `pnpm test` | T6.5 ancora parziale: oggi 11 test smoke | — |
| T10 | ✅ ~~`smoke-giro-test.py` che usa da solo il simulatore di stampa~~ — fatto 3/11: durante il giro le stampanti puntano a `fake-printer.mjs` (porta 9199) e poi tornano com'erano; `SMOKE_REAL_PRINTER=1` per stampare davvero. Il caso "stampante spenta e riaccesa" è anche in `flows.test.ts` | Evitare decine di ticket sulla stampante reale | — |
| T11 | Stampante del pilota con IP sulla rete del locale (prenotazione DHCP o IP statico corretto) | Eliminare l'alias manuale `ifconfig` usato nei test | on-site |
| T12 | Formazione staff (T6.6) con la nuova comanda Ora/Segue e Marcia (uguale su palmare e cassa) | — | ½ giornata |
| T20 | ✅ ~~**Ticket ANNULLO al reparto giusto**: oggi esce sempre sulla stampante Cucina, anche per pizze e bevande~~ — fatto 16/10 (`fix-16ott`): annullo alla stampante del reparto del piatto | Con più stampanti l'annullo arriva al reparto sbagliato | 0,25 g |
| T21 | ✅ ~~**Bozza del palmare dopo un ricaricamento**: verificare che i piatti non spediti non si perdano se la pagina si ricarica con l'Edge online~~ — fatto 20/10 (`fix-16ott`): bozza ripresa dal dispositivo e rimandata all'Edge | Un tablet che si riavvia non deve perdere la comanda | 0,5 g |
| T22 | ✅ ~~**Libera tavolo**: pulsante per liberare un tavolo aperto per errore (senza comande né conto)~~ — fatto 16/10 (`fix-16ott`): "Chiudi tavolo senza incasso" con PIN, anche con ordini (F4) | Oggi resta occupato finché non si incassa o si chiude la giornata | 0,25 g |
| T23 | ✅ ~~**Marcia ▶ suggerita** anche dopo Spedisci: oggi il suggerimento guarda solo la bozza, dopo l'invio chiede la portata~~ — fatto 20/10 (`fix-16ott`): suggerisce anche le portate già spedite in attesa | Un tocco in meno per il cameriere | 0,25 g |
| T25 | ✅ ~~Servizio proposto all'apertura cassa salta pranzo/cena già usati; smoke test in sequenza; CI senza e2e~~ — fatto 14/10, in `main` | La CI falliva sempre; il secondo smoke test della giornata falliva | — |
| T27 | ✅ ~~**Unire PR #6** (`feat/sala-modifica-tavolo`): scheda tavolo nel Sala Builder (etichetta, coperti, elimina al tocco), blocco eliminazione di tavoli/sale in uso, etichette uniche~~ — unita in `main` il 14/10 | Pronto e testato, non ancora in `main` | — |
| T28 | ✅ ~~**Sala Builder: tavoli virtuali** (Asporto/Delivery) disegnati in alto a sinistra sopra i tavoli di ogni sala~~ — fatto 20/10 (`fix-16ott`): Asporto/Delivery fuori dalla mappa dell'editor | Possono coprire un tavolo vero e intercettarne il tocco | 0,25 g |
| T24 | ✅ ~~Script di reset dell'ambiente di test~~ — fatto 14/10: `./scripts/dev-up.sh --reset-edge` (Edge da zero, riprovisionata) | Oggi la pulizia si fa a mano | — |

### P2 — pulizia tecnica e Fase 7

| # | Attività | Perché |
|---|----------|--------|
| T13 | ✅ ~~Seed `pnpm --filter @pizzaguys/db seed` resta appeso a fine esecuzione~~ — fatto 14/10: `closeAllDb()` a fine script | Connessione DB non chiusa |
| T14 | ✅ ~~`drizzle.config.ts` non legge `.env`~~ — risolto: `process.loadEnvFile` | Serviva `source .env` prima di `pnpm db:migrate` |
| T15 | ✅ ~~`*.tsbuildinfo` tracciati in git~~ — risolto (nessuno tracciato) | Rumore nei diff |
| T16 | Redis avviato da Docker ma non usato dal codice (`REDIS_URL` non letta) | Rimuovere o pianificarne l'uso |
| T17 | Integrazione RT Micrelec Hydra SF20 (T7.1) | Scontrino fiscale e Z reali |
| T18 | ✅ ~~Stato stampante (carta finita, coperchio aperto) via comandi ESC/POS di stato~~ — fatto 2/11 con il piano rete R3: coda di stampa, stato DLE EOT, stampante di riserva | Diagnostica in cassa |
| T29 | Aggiornare le action della CI (`checkout`, `setup-node`, `pnpm/action-setup` su Node 20, deprecato) e verificare il passaggio di `ubuntu-latest` a Ubuntu 26 (dal 19/10) | Avvisi nella CI del 14/10 |

---

## 2b. In attesa di informazioni (T4, T5, T6 on hold — 3/10)

**Mini PC / rete del locale (sblocca T4)**
- [ ] Terminale touch già nel locale: **Windows 10 Enterprise LTSC 2019** (1809, build 17763), touch 10 punti, con stampanti e fiscale collegati. Decidere se l'Edge gira lì (servizio Windows, nessun hardware nuovo) o su un mini PC Linux (script già pronto). Servono: tipo sistema (32/64 bit), CPU, RAM, disco, come sono collegate le stampanti (USB/seriale/rete) — oggi il bridge supporta solo stampanti di rete
- [ ] Modello e sistema operativo (lo script presuppone **Ubuntu + systemd**)
- [ ] Rete del locale: router, subnet, IP fisso del mini PC
- [ ] Stampanti del pilota: quante, modelli, rete o USB, IP
- [ ] Tablet sul Wi-Fi della stessa rete del mini PC (porte 4100 / 5174)
- [ ] Accesso internet verso il cloud; accesso remoto per manutenzione
- [ ] Chi installa e quando

**Cucina / titolare (sblocca T5, T6)**
- [ ] Categorie → reparto (Cucina, Pizzeria, Bar, Chef)
- [ ] Allergeni confermati piatto per piatto

---

## 3. Ordine proposto

1. Giro di validazione della sezione 1 (30–45 min insieme, con la ST30 collegata)
2. P0: ✅ T1, T2, T3, T19 · T4/T5/T6 on hold fino alle informazioni della sezione 2b
3. Giro di prova con il cliente su `main` (checklist sezione **T**, stampa sulla ST30, palmare anche da smartphone)
4. Decisioni aperte: X DOLCE (il PIN sullo storno è fatto; l'Edge gira sul PC Windows del locale con l'app desktop)
5. P1 in base alla data del pilota (T20–T23 sono piccoli e utili prima della formazione)
