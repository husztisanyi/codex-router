- **API-billed routes can pin both sides of failover.** `"failoverSource": false`
  keeps a selected route from moving automatically to another model, while
  `"failoverCandidate": false` separately keeps it out of automatic destination
  ranking. The existing behavior remains unchanged unless the new boolean is
  explicitly false.
