# App Windows (Pizza Guys Desktop)

Contenitore Electron che mette in un solo programma l'Edge, la cassa (:5173), il palmare (:5174) e il KDS (:5175).
Non modifica il codice di Edge e web app: le impacchetta così come sono (`apps/desktop`).

## Cosa fa
- Avvia l'Edge come processo separato e lo riavvia se si blocca. Log in un file al giorno (`app-AAAA-MM-GG.log`, `edge-AAAA-MM-GG.log`), tenuti 7 giorni.
- Serve cassa/palmare/KDS in rete locale: i tablet aprono `http://pizzaguys-cassa.local:5174` (palmare) e `:5175` (KDS), o l'IP del PC. Il nome resta valido anche se il router cambia l'IP (mDNS, UDP 5353).
- Configurazione in `edge.env` (versione ZIP: accanto all'exe; installata: `%APPDATA%\Pizza Guys`), creata dal template e mai sovrascritta. `KIOSK=true` = schermo intero.
- Backup del database ad ogni avvio e alle 4 di notte, tenuti 7 giorni (sempre almeno gli ultimi 3).
- In cassa il pulsante "Rete" apre lo Stato rete (stampanti, palmari, KDS, Cloud) con cosa fare.
- Avvio automatico al login di Windows.

## Costruire
Prerequisito: build di packages, edge-api e delle tre web app (`pnpm turbo build`).

    pnpm install
    pnpm --filter @pizzaguys/desktop dist:win     # installatore NSIS in apps/desktop/release (da eseguire sul Mac/Windows)

**Versione ZIP (quella usata nel locale)**, dal Mac: `pnpm --filter @pizzaguys/desktop zip:win`
(dopo `pnpm turbo build`). Crea `apps/desktop/release/PizzaGuys-<versione>-win-x64.zip` con l'app,
`extras/` (LEGGIMI, firewall, edge.env di esempio) e la cartella `dati` vuota. Aggiornamento sul PC:
vedi `extras/LEGGIMI.txt` (cartella vecchia rinominata, si ricopiano `dati` ed `edge.env`).

Firewall: nella versione ZIP `extras/Apri-porte-firewall.bat` (come amministratore) apre TCP 4100, 5173-5175 e UDP 5353 (nome in rete). L'installatore NSIS usa `build/installer.nsh` (non in git): va aggiunta anche lì la regola UDP 5353 se si torna all'installatore.

## Da verificare sul PC reale (Windows 10 LTSC 1809)
- L'app parte e il modulo SQLite si carica.
- Stampanti di rete (porta 9100) raggiungibili; i tablet aprono il palmare.
- Il fiscale resta mock finché in `edge.env` non si imposta `FISCAL_BRIDGE_MODE=axonfpid` (sotto).
- Installatore non firmato: SmartScreen chiede "Esegui comunque".

## Stampante fiscale (RT)
La cassa non parla direttamente con la Hydra II RT: scrive ogni scontrino come file di comandi SF20
nella cartella di ascolto di **axonFPiD** (il Server di Stampa installato sul PC del locale) e legge
la risposta `Response_<nome>.xml` che axonFPiD scrive nella stessa cartella.

    Cassa / palmare → Edge (app Windows) → file .TXT in CARTELLA_STAMPA → axonFPiD → RT
                                         ← Response_<nome>.xml          ←

Per attivarla, in `edge.env`:

    FISCAL_BRIDGE_MODE=axonfpid
    AXONFPID_DIR=C:\AXONFPID_PRO_V7\CARTELLA_STAMPA

In axonFPiD (Server di Stampa) va spuntata **"Attiva Ricerca Automatica File di Stampa su Cartella"**
(cartella `C:\AXONFPID_PRO_V7\CARTELLA_STAMPA`, estensione `TXT`) e premuto Salva: senza, i file restano
nella cartella e non stampa nulla. Le caselle "Attiva Annullo…" restano spente (la ristampa per timeout
rischia scontrini doppi: la cassa gestisce già il timeout).

poi chiudi e riapri l'app. axonFPiD deve essere avviato (o la cartella raggiungibile in rete se gira su
un altro PC). Se `AXONFPID_DIR` manca l'Edge non parte e il motivo è nel log `edge-AAAA-MM-GG.log`.

Cosa fa oggi:
- **Scontrino**: righe, sottototale e pagamenti (contanti, POS/Satispay, buono pasto, misti). Lo sconto
  in euro e i centesimi di arrotondamento sono distribuiti sui prezzi delle righe, così righe e
  pagamenti quadrano al centesimo (l'RT rifiuta prezzi negativi o totali diversi). Quando sarà noto il
  comando SF20 di sconto si potrà stampare una riga "Sconto" separata.
- **Timeout**: se l'RT non risponde entro `AXONFPID_TIMEOUT_MS` l'incasso resta "da verificare" e
  non viene mai ripetuto da solo ([`ANNULLO-SCONTRINO-RT.md`](ANNULLO-SCONTRINO-RT.md)).
- **Chiusura Z**: si esegue dal pannello dell'RT; nella chiusura giornaliera la cassa chiede il
  numero della Z e lo registra, così la giornata si chiude e va al Cloud. HuBbì non invia mai la Z.
- **Non ancora abilitati** (serve il protocollo ufficiale o una prova controllata): annullo/reso
  automatico, fattura, apertura cassetto. Il conto a 0 € (omaggio) non va all'RT.

Prova del 15/12/2026 (RT 8AMTN027526): il file SF20 generato dalla cassa (`3/S/PROVA//1/0.10/1/10///0/`,
`U/`, `5/1/0.10////PC//`) è stato stampato correttamente (documento 1936-0025, PROVA 10% 0,10, contanti):
confermati reparto 1 = IVA 10%, quantità/prezzo e pagamento contanti 1/PC.
Impostazioni axonFPiD necessarie: in "LOG e File di Risposta" la cartella LOG e Flag va messa su
`CARTELLA_STAMPA` con **solo "Attiva Response XML"** spuntato (log e flag spenti, per non mettere altri
file nella cartella di stampa). Risposta reale: `Response_PROVA03.xml` con ESITO OK, REPLY 00,
DEVICE_STATUS 00, FISCAL_STATUS 02 (nessun numero documento: il numero RT non arriva alla cassa).

Prima del servizio: prova a locale chiuso con il titolare, importo minimo, poi annullo dal pannello
dell'RT. I campi SF20 marcati "DA VERIFICARE" in `services/hardware-bridge/src/axonfpid/sf20.ts`
(reparti per aliquota, flag servizio, lunghezza descrizione) vanno confermati in quella prova.
