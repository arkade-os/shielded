---- MODULE RenewalHandoff ----
EXTENDS Naturals

\* src/rollup/renewal-journal.ts: Read and Finish split settle at an await.
\* Handoff is close and reopen. Advance is verified relocate or batch replay.
\* Clear removes the obsolete intent. Register saves the next onIntent.
CONSTANTS Owners, Fault
VARIABLES owner, waiting, advanced, journal, registered
vars == <<owner, waiting, advanced, journal, registered>>

Init == /\ owner = 1 /\ waiting = {}
        /\ advanced = FALSE /\ journal = "prior" /\ registered = FALSE

Read == /\ ~advanced /\ journal = "prior" /\ owner \notin waiting
        /\ waiting' = waiting \cup {owner}
        /\ UNCHANGED <<owner, advanced, journal, registered>>

Handoff == /\ owner < Owners /\ ~registered
           /\ owner' = owner + 1
           /\ UNCHANGED <<waiting, advanced, journal, registered>>

Finish == \E writer \in waiting :
            /\ waiting' = waiting \ {writer}
            /\ journal' = CASE writer = owner -> "flushed"
                             [] Fault = "lateSave" -> "flushed"
                             [] Fault = "lateDelete" -> "empty"
                             [] OTHER -> journal
            /\ UNCHANGED <<owner, advanced, registered>>

Advance == /\ ~advanced /\ owner \notin waiting
           /\ advanced' = TRUE
           /\ UNCHANGED <<owner, waiting, journal, registered>>

\* The old outpoint is permanently unavailable once the archive moves.
Clear == /\ advanced /\ journal \in {"prior", "flushed"} /\ Fault # "oldRead"
         /\ journal' = "empty"
         /\ UNCHANGED <<owner, waiting, advanced, registered>>

Register == /\ advanced /\ journal = "empty" /\ ~registered
            /\ registered' = TRUE /\ journal' = "next"
            /\ UNCHANGED <<owner, waiting, advanced>>

Next == Read \/ Handoff \/ Finish \/ Advance \/ Clear \/ Register \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Finish) /\ WF_vars(Advance)
        /\ WF_vars(Clear) /\ WF_vars(Register)
TypeOK == /\ owner \in 1..Owners /\ waiting \subseteq 1..owner
          /\ {advanced, registered} \subseteq BOOLEAN
          /\ journal \in {"prior", "flushed", "empty", "next"}
Successor == registered => journal = "next"
Progress == <>registered
====
