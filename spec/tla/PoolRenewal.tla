---- MODULE PoolRenewal ----
EXTENDS Naturals

\* One persisted intent for a head and one reserve. 0 is the old outpoint,
\* 1 the renewal and 2 an unrelated payment to the same pool script.
CONSTANTS MixReserve, SkipOutput, SkipLineage, ForgetIntent, NoRestart
VARIABLES outcome, pending, archive, running, crashed, caughtUp
vars == <<outcome, pending, archive, running, crashed, caughtUp>>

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

\* Only one round can spend the old head. A competing batch uses the
\* normal batch replay path and must never be adopted as a renewal.
Round == /\ outcome = "queued"
         /\ outcome' \in {"renewed","failed","otherBatch"}
         /\ UNCHANGED <<pending, archive, running, crashed, caughtUp>>

Replay == /\ outcome = "otherBatch" /\ running /\ pending
          /\ outcome' = "replayed"
          /\ UNCHANGED <<pending, archive, running, crashed, caughtUp>>

Crash == /\ pending /\ ~crashed
         /\ crashed' = TRUE /\ running' = FALSE
         /\ pending' = ~ForgetIntent
         /\ UNCHANGED <<outcome, archive, caughtUp>>
Restart == /\ ~running /\ ~NoRestart /\ running' = TRUE
           /\ UNCHANGED <<outcome, pending, archive, crashed, caughtUp>>

CatchUp == /\ outcome = "renewed" /\ ~caughtUp /\ caughtUp' = TRUE
           /\ UNCHANGED <<outcome, pending, archive, running, crashed>>

\* Without a complete transaction there is no adoption. While the index
\* catches up, even an internally consistent VTXO report can disagree
\* with the asset packet or output amount of its source transaction.
Adopt == /\ running /\ pending /\ outcome = "renewed" /\ archive = Pool(0)
         /\ \E row \in (IF caughtUp THEN {Renewed} ELSE Reports) :
             /\ MixReserve \/ row.reserve = row.head
             /\ SkipOutput \/ (row.units = Renewed.units /\ row.sats = Renewed.sats)
             /\ SkipLineage \/ (row.round = Renewed.round /\ row.packet = archive.packet)
             /\ archive' = row
         /\ UNCHANGED <<outcome, pending, running, crashed, caughtUp>>

Clear == /\ pending /\ running /\ outcome \notin {"queued","otherBatch"}
         /\ outcome # "renewed" \/ archive.head # 0
         /\ pending' = FALSE
         /\ UNCHANGED <<outcome, archive, running, crashed, caughtUp>>

Next == Round \/ Replay \/ Crash \/ Restart \/ CatchUp \/ Adopt \/ Clear \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Round) /\ WF_vars(Restart)
        /\ WF_vars(CatchUp) /\ WF_vars(Adopt) /\ WF_vars(Clear) /\ WF_vars(Replay)
TypeOK == /\ outcome \in {"queued","renewed","failed","otherBatch","replayed"}
          /\ archive \in Reports \cup {Pool(0)}
          /\ {pending,running,crashed,caughtUp} \subseteq BOOLEAN
SameTx == archive.head = archive.reserve
ValuePreserved == archive.units = 10 /\ archive.sats = 330
Lineage == archive.round = archive.head /\ archive.packet = 7
NoFalseRenewal == archive.head # 0 => outcome = "renewed"
Recoverable == ~pending => (outcome \notin {"queued","otherBatch"} /\ (outcome = "renewed" => archive = Renewed))
Settled == <>~pending
====
