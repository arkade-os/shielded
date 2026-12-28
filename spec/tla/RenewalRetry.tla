---- MODULE RenewalRetry ----
EXTENDS Naturals
CONSTANT Fault
VARIABLES due, claim, journal, lost, fees
vars == <<due, claim, journal, lost, fees>>

\* Neither listener recorded a failure. The indexer can still show the old
\* head unspent even while arkd owns it or has already settled it.
Init == /\ due = FALSE /\ claim = "old" /\ journal = "old"
        /\ lost = FALSE /\ fees = 0

Due == /\ ~due /\ due' = TRUE /\ UNCHANGED <<claim, journal, lost, fees>>
Release == /\ claim \in {"old", "orphan"} /\ Fault # "stalled"
           /\ claim' = "free" /\ UNCHANGED <<due, journal, lost, fees>>

Refusal == /\ due /\ journal = "old" /\ claim \in {"old","orphan","settled"}
           /\ journal' = IF Fault = "drop" THEN "none" ELSE journal
           /\ UNCHANGED <<due, claim, lost, fees>>
Register == /\ claim = "free" /\ journal = "old" /\ Fault # "wait"
            /\ (due \/ Fault = "early")
            /\ claim' = "reply" /\ UNCHANGED <<due, journal, lost, fees>>
LoseReply == /\ claim = "reply" /\ ~lost /\ lost' = TRUE
             /\ claim' = "orphan" /\ UNCHANGED <<due, journal, fees>>
Record == /\ claim = "reply" /\ claim' = "new" /\ journal' = "new"
          /\ UNCHANGED <<due, lost, fees>>

Settle(id) == /\ claim = id /\ journal = id
              /\ claim' = "settled" /\ fees' = fees + 1
              /\ UNCHANGED <<due, journal, lost>>
Verify == /\ claim = "settled" /\ journal # "none"
          /\ claim' = "verified" /\ journal' = "none"
          /\ UNCHANGED <<due, lost, fees>>
RepeatChunk == /\ Fault = "repeat" /\ claim = "verified" /\ lost /\ fees = 1
               /\ fees' = 2 /\ UNCHANGED <<due, claim, journal, lost>>

Next == Due \/ Release \/ Refusal \/ Register \/ LoseReply \/ Record \/
        Settle("old") \/ Settle("new") \/ Verify \/ RepeatChunk \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Due) /\ WF_vars(Release) /\ WF_vars(Register)
        /\ WF_vars(Record) /\ WF_vars(Settle("new")) /\ WF_vars(Verify)
TypeOK == /\ claim \in {"old","free","reply","orphan","new","settled","verified"}
          /\ journal \in {"old","new","none"} /\ {due,lost} \subseteq BOOLEAN /\ fees \in Nat
Durable == /\ ((journal = "none") <=> (claim = "verified"))
           /\ (claim \in {"old","free","reply","orphan"} => journal = "old")
           /\ (claim = "new" => journal = "new")
Scheduled == claim \in {"reply","orphan","new"} => due
SingleCharge == fees <= 1
Progress == <>(claim = "verified")
====
