---- MODULE RenewalHandoff ----
EXTENDS Naturals

\* src/rollup/renewal-journal.ts: Read and Finish split settle at an await.
\* Handoff is close and reopen. Advance is verified relocate or batch replay.
\* Clear removes the obsolete intent. Register saves the next onIntent.
CONSTANTS Owners, Fault
VARIABLES owner, waiting, advanced, journal, registration
vars == <<owner, waiting, advanced, journal, registration>>

Init == /\ owner = 1 /\ waiting = {}
        /\ advanced = FALSE /\ journal = "prior" /\ registration = "free"

Read == /\ ~advanced /\ journal = "prior" /\ owner \notin waiting
        /\ waiting' = waiting \cup {owner}
        /\ UNCHANGED <<owner, advanced, journal, registration>>

Handoff == /\ owner < Owners /\ registration # "saved"
           /\ owner' = owner + 1
           /\ UNCHANGED <<waiting, advanced, journal, registration>>

Finish == \E writer \in waiting :
            /\ waiting' = waiting \ {writer}
            /\ journal' = CASE writer = owner -> "flushed"
                             [] Fault = "lateSave" -> "flushed"
                             [] Fault = "lateDelete" -> "empty"
                             [] OTHER -> journal
            /\ UNCHANGED <<owner, advanced, registration>>

Advance == /\ ~advanced /\ owner \notin waiting
           /\ advanced' = TRUE
           /\ UNCHANGED <<owner, waiting, journal, registration>>

\* The old outpoint is permanently unavailable once the archive moves.
Clear == /\ advanced /\ journal \in {"prior", "flushed"} /\ Fault # "oldRead"
         /\ journal' = "empty"
         /\ UNCHANGED <<owner, waiting, advanced, registration>>

CanRegister == advanced /\ journal = "empty" /\ registration = "free"
LoseReply == /\ CanRegister /\ owner < Owners
             /\ owner' = owner + 1 /\ registration' = "unconfirmed"
             /\ UNCHANGED <<waiting, advanced, journal>>

Release == /\ registration = "unconfirmed" /\ Fault # "stalledQueue"
           /\ registration' = "free"
           /\ UNCHANGED <<owner, waiting, advanced, journal>>

Register == /\ CanRegister
            /\ registration' = "saved" /\ journal' = "next"
            /\ UNCHANGED <<owner, waiting, advanced>>

Next == Read \/ Handoff \/ Finish \/ Advance \/ Clear \/ LoseReply \/ Release \/ Register \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Finish) /\ WF_vars(Advance)
        /\ WF_vars(Clear) /\ WF_vars(Release) /\ WF_vars(Register)
TypeOK == /\ owner \in 1..Owners /\ waiting \subseteq 1..owner
          /\ advanced \in BOOLEAN /\ registration \in {"free", "unconfirmed", "saved"}
          /\ journal \in {"prior", "flushed", "empty", "next"}
Successor == registration = "saved" => journal = "next"
Progress == <>(registration = "saved")
====
