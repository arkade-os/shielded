---- MODULE PoolRenewal ----
EXTENDS Naturals

\* One persisted intent for a head and one reserve. 0 is the old outpoint,
\* 1 the renewal and 2 an unrelated payment to the same pool script.
CONSTANTS MixReserve, SkipOutput, SkipLineage, ForgetIntent, NoRestart, ForgetFlush, IgnorePending, DropOnTimeout
VARIABLES outcome, pending, archive, running, crashed, caughtUp, flushed, flushes, batch
vars == <<outcome, pending, archive, running, crashed, caughtUp, flushed, flushes>>
allVars == <<vars, batch>>

Pool(id) == [head |-> id, reserve |-> id, units |-> 10, sats |-> 330, round |-> id, packet |-> 7]
Renewed == Pool(1)
Gift == [Renewed EXCEPT !.reserve = 2]
WrongAsset == [Renewed EXCEPT !.units = 11]
WrongValue == [Renewed EXCEPT !.sats = 331]
WrongRound == [Renewed EXCEPT !.round = 2]
WrongPacket == [Renewed EXCEPT !.packet = 8]
Reports == {Renewed, Gift, WrongAsset, WrongValue, WrongRound, WrongPacket}

Init == /\ outcome = "queued" /\ pending = TRUE /\ archive = Pool(0)
        /\ running = TRUE /\ crashed = FALSE /\ caughtUp = FALSE
        /\ flushed = FALSE /\ flushes = 0 /\ batch = FALSE

\* Only one round can spend the old head. A competing batch uses the
\* normal batch replay path and must never be adopted as a renewal.
Round == /\ outcome = "queued"
         /\ outcome' \in {"renewed","failed","otherBatch"}
         /\ UNCHANGED <<pending, archive, running, crashed, caughtUp, flushed, flushes>>

Replay == /\ outcome = "otherBatch" /\ running /\ pending
          /\ outcome' = "replayed"
          /\ UNCHANGED <<pending, archive, running, crashed, caughtUp, flushed, flushes>>

\* Count completed flushes after a confirmed round failure. The subsequent
\* indexer read can still fail, including across a service restart.
Flush == /\ outcome = "failed" /\ pending /\ running /\ ~flushed
         /\ flushed' = TRUE /\ flushes' = flushes + 1
         /\ UNCHANGED <<outcome, pending, archive, running, crashed, caughtUp>>

Timeout == /\ running /\ pending /\ ~flushed /\ ~caughtUp /\ archive = Pool(0)
           /\ pending' = ~DropOnTimeout
           /\ UNCHANGED <<outcome, archive, running, crashed, caughtUp, flushed, flushes>>

Crash == /\ pending /\ ~crashed
         /\ crashed' = TRUE /\ running' = FALSE
         /\ pending' = ~ForgetIntent
         /\ flushed' = (flushed /\ ~ForgetFlush)
         /\ UNCHANGED <<outcome, archive, caughtUp, flushes>>
Restart == /\ ~running /\ ~NoRestart /\ running' = TRUE
           /\ UNCHANGED <<outcome, pending, archive, crashed, caughtUp, flushed, flushes>>

CatchUp == /\ (outcome \in {"renewed","replayed"} \/ flushed) /\ ~caughtUp /\ caughtUp' = TRUE
           /\ UNCHANGED <<outcome, pending, archive, running, crashed, flushed, flushes>>

\* Without a complete transaction there is no adoption. While the index
\* catches up, even an internally consistent VTXO report can disagree
\* with the asset packet or output amount of its source transaction.
Adopt == /\ running /\ pending /\ ~batch /\ outcome = "renewed" /\ archive = Pool(0)
         /\ \E row \in (IF caughtUp THEN {Renewed} ELSE Reports) :
             /\ MixReserve \/ row.reserve = row.head
             /\ SkipOutput \/ (row.units = Renewed.units /\ row.sats = Renewed.sats)
             /\ SkipLineage \/ (row.round = Renewed.round /\ row.packet = archive.packet)
             /\ archive' = row
         /\ UNCHANGED <<outcome, pending, running, crashed, caughtUp, flushed, flushes>>

Clear == /\ pending /\ running /\ outcome \notin {"queued","otherBatch"}
         /\ outcome # "renewed" \/ archive.head # 0
         /\ outcome # "failed" \/ (flushed /\ caughtUp)
         /\ pending' = FALSE
         /\ UNCHANGED <<outcome, archive, running, crashed, caughtUp, flushed, flushes>>

\* A customer waits throughout. While settlement evidence is incomplete,
\* starting a new batch on the old head prevents renewal adoption.
StartBatch == /\ running /\ ~batch
              /\ (~pending /\ caughtUp) \/ (IgnorePending /\ outcome = "renewed" /\ ~caughtUp /\ archive = Pool(0))
              /\ batch' = TRUE /\ UNCHANGED vars
Recover == Round \/ Replay \/ Crash \/ Restart \/ Timeout \/ Flush \/ CatchUp \/ Adopt \/ Clear
Next == (Recover /\ UNCHANGED batch) \/ StartBatch \/ UNCHANGED allVars
Spec == Init /\ [][Next]_allVars /\ WF_vars(Round) /\ WF_vars(Restart)
        /\ WF_allVars(StartBatch)
        /\ WF_vars(Flush)
        /\ WF_vars(CatchUp) /\ WF_vars(Adopt) /\ WF_vars(Clear) /\ WF_vars(Replay)
TypeOK == /\ outcome \in {"queued","renewed","failed","otherBatch","replayed"}
          /\ archive \in Reports \cup {Pool(0)}
          /\ {pending,running,crashed,caughtUp,flushed,batch} \subseteq BOOLEAN
          /\ flushes \in Nat
OneFlush == flushes <= 1
FreshHead == batch => (~pending /\ caughtUp)
SameTx == archive.head = archive.reserve
ValuePreserved == archive.units = 10 /\ archive.sats = 330
Lineage == archive.round = archive.head /\ archive.packet = 7
NoFalseRenewal == archive.head # 0 => outcome = "renewed"
Recoverable == ~pending => (outcome \notin {"queued","otherBatch"} /\
                            (outcome = "renewed" => archive = Renewed) /\
                            (outcome = "failed" => (flushed /\ caughtUp)))
Settled == <>~pending
CustomerProgress == <>batch
====
