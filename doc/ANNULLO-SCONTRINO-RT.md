# Doppio scontrino e annullo documenti (RT)

## Caso 1 — incasso "da verificare" (timeout RT)
- Se l'RT non risponde in tempo, lo scontrino **potrebbe essere uscito**. Il bridge restituisce `uncertain: true` + `pendingRef` (`RT-<fileId>`); non c'è nessun nuovo invio automatico.
- L'incasso NON viene registrato e il tavolo resta bloccato: ogni nuovo pagamento risponde `409 RECEIPT_PENDING_VERIFICATION` (nessun secondo scontrino possibile).
- Un responsabile controlla l'ultimo documento sull'RT e, con il suo PIN, risolve (`POST /api/pos/tables/:id/pending-receipt/resolve`):
  - `ISSUED` (+ n. documento RT): la cassa completa l'incasso **senza riemettere** (`resumePendingId`), con controllo dell'importo;
  - `NOT_ISSUED`: il blocco cade e si può riprovare.
- Elenco: `GET /api/pos/pending-receipts`. Lo stato è salvato in `runtime_state` (sopravvive al riavvio). Audit: `RECEIPT_PENDING_RESOLVED`.

## Caso 2 — annullo documento rafforzato
`POST /api/fiscal-documents/:id/void` e `/void-restore` richiedono: PIN di un responsabile (non cameriere), motivo (min. 3 caratteri) e, per i documenti RT, il numero del documento di annullo sull'RT (`rtVoidNumber`; automatico quando il comando sarà abilitato). Motivo e numero finiscono nel documento e nell'audit.

## Caso 3 — annullo automatico sull'RT (BLOCCATO)
`HardwareBridge.voidReceipt()` esiste: nel mock funziona, in `AxonFpidFiscal` restituisce `unsupported` e **non invia nulla** all'RT.
Per abilitarlo serve il comando SF20 di annullo/reso (da Micrelec/A.P.esse o da una cattura del traffico di Zucchetti). Procedura di prova, solo a locale chiuso e con OK del titolare: scontrino minimo → annullo → verifica sul display/rapporto RT. Mai inviare Z da HuBbì.
Anche la lettura dell'ultimo documento (`0/3/`) non ha un formato di risposta documentato: finché non lo è, la verifica resta manuale.

## Chiusura Z con l'RT
Con `FISCAL_BRIDGE_MODE=axonfpid` HuBbì non invia la Z: si esegue dal pannello dell'RT e nella chiusura giornaliera si inserisce il numero stampato (`POST /api/closure/z-report` con `manualZNumber`; senza numero risponde `409 Z_MANUAL_REQUIRED`). Il numero finisce nel report, nell'audit (`manual: true`) e nella chiusura inviata al Cloud.

## Da confermare
- Formula dello scontrino "alla romana" con il commercialista.
