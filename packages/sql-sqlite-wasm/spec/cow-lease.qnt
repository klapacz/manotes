// Cooperative lease in src/cow-opfs-vfs.ts, with exhaustive progress checked
// in src/cow-opfs-vfs.model.test.ts. Model one branch and another local pager.
// A notification is an interchangeable hint, coalesced by recipient.
// Acquisition assumes browser cleanup completes within CowStore's retry window.
module cowLease {
  type Worker = { live: bool, cache: str, primary: bool, other: bool, requested: bool }
  type State = {
    workers: int -> Worker,
    queue: List[int],
    web: int,
    handles: int,
    ready: bool,
    inbox: Set[int],
    branchExists: bool,
    lastIoSafe: bool,
  }

  var s: State
  pure val ids = Set(0, 1, 2)
  pure val none = -1
  pure val idle: Worker = { live: true, cache: "closed", primary: false, other: false, requested: false }

  action start(count: int): bool = s' = {
    workers: ids.mapBy(i => idle.with("live", i < count)),
    queue: List(),
    web: none,
    handles: none,
    ready: false,
    inbox: Set(),
    branchExists: true,
    lastIoSafe: true,
  }

  action init = start(3)
  action initTwo = start(2)

  pure def awake(t: State, i: int): bool = t.web == i and t.ready
  pure def locked(w: Worker): bool = w.primary or w.other
  pure def queued(t: State, i: int): bool = t.queue.foldl(false, (found, j) => found or i == j)
  pure def live(t: State): Set[int] = ids.filter(i => t.workers.get(i).live)

  pure def save(t: State, i: int, w: Worker): State =
    t.with("workers", t.workers.set(i, w))

  pure def yieldIfRequested(t: State, i: int): State = {
    val w = t.workers.get(i)
    if (awake(t, i) and w.requested and not(locked(w)))
      save(t, i, w.with("requested", false)).with("web", none).with("handles", none).with("ready", false)
    else t
  }

  pure def notify(t: State, i: int): Set[int] =
    t.inbox.union(live(t).exclude(Set(i)))

  // The queued request retries until its Web Lock callback starts.
  action request(i: int): bool = all {
    not(queued(s, i)), s.web != i,
    s' = s.with("queue", s.queue.append(i)).with("inbox", notify(s, i)),
  }
  action retry(i: int): bool = all {
    queued(s, i), notify(s, i) != s.inbox,
    s' = s.with("inbox", notify(s, i)),
  }
  action drop(i: int): bool = all {
    s.inbox.contains(i),
    s' = s.with("inbox", s.inbox.exclude(Set(i))),
  }
  action deliver(i: int): bool = all {
    s.inbox.contains(i),
    val t = s.with("inbox", s.inbox.exclude(Set(i)))
    val w = s.workers.get(i).with("requested", queued(s, i) or s.web == i)
    s' = yieldIfRequested(save(t, i, w), i),
  }

  val canGrant = s.web == none and s.queue.length() > 0
  val canCleanUp = s.handles != none and not(live(s).contains(s.handles))
  val canAcquire = s.web != none and not(s.ready) and s.handles == none

  action grant = all {
    canGrant,
    s' = s.with("web", s.queue.head()).with("queue", s.queue.tail()),
  }
  action cleanup = all {
    canCleanUp,
    s' = s.with("handles", none),
  }
  action acquire = all {
    canAcquire,
    val w = s.workers.get(s.web)
    val cache = if (w.cache == "stale") "current"
      else if (w.cache == "tombstone") "deleted"
      else w.cache
    // The callback opens the handles and replays all peer updates before
    // exposing releaseLock. A tombstone survives deletion and recreation.
    s' = save(s, s.web, w.with("cache", cache)).with("handles", s.web).with("ready", true),
  }

  action exit(i: int): bool = {
    val remaining = s.queue.foldl(List(), (q, j) => if (i == j) q else q.append(j))
    val t = save(s, i, idle.with("live", false))
      .with("queue", remaining).with("inbox", s.inbox.exclude(Set(i)))
    // Web Locks and OPFS handles can be reclaimed at different times.
    s' = if (s.web == i) t.with("web", none).with("ready", false) else t
  }

  pure def recordIo(t: State, i: int, pager: bool): State =
    t.with("lastIoSafe", awake(t, i) and t.handles == i
      and (not(pager) or (t.branchExists and t.workers.get(i).cache == "current")))

  action openAndReadHeader(i: int): bool = all {
    awake(s, i), s.branchExists, s.workers.get(i).cache == "closed",
    val t = save(s, i, s.workers.get(i).with("cache", "current"))
    s' = yieldIfRequested(recordIo(t, i, true), i),
  }
  action lockPrimary(i: int): bool = {
    val w = s.workers.get(i)
    all {
      awake(s, i), not(w.primary), w.cache != "closed", w.cache != "deleted",
      s' = save(recordIo(s, i, true), i, w.with("primary", true)),
    }
  }
  action lockOther(i: int): bool = all {
    awake(s, i), not(s.workers.get(i).other),
    s' = save(recordIo(s, i, false), i, s.workers.get(i).with("other", true)),
  }
  action unlock(i: int, primary: bool): bool = {
    val w = s.workers.get(i)
    all {
      if (primary) w.primary else w.other,
      val unlocked = if (primary) w.with("primary", false) else w.with("other", false)
      s' = yieldIfRequested(save(s, i, unlocked), i),
    }
  }
  action closePager(i: int): bool = {
    val w = s.workers.get(i)
    all {
      not(w.primary), w.cache != "closed",
      s' = save(s, i, w.with("cache", "closed")),
    }
  }

  action pagerIO(i: int): bool = all {
    s.workers.get(i).primary,
    s' = recordIo(s, i, true),
  }
  action commit(i: int): bool = all {
    s.workers.get(i).primary,
    val peers = ids.mapBy(j => {
      val w = s.workers.get(j)
      if (i != j and w.cache == "current") w.with("cache", "stale") else w
    })
    s' = recordIo(s, i, true).with("workers", peers),
  }
  action changeBranch(i: int): bool = all {
    awake(s, i), s.workers.get(i).cache == "closed",
    val peers = ids.mapBy(j => {
      val w = s.workers.get(j)
      if (s.branchExists and (w.cache == "current" or w.cache == "stale"))
        w.with("cache", "tombstone")
      else w
    })
    val t = recordIo(s, i, false).with("workers", peers).with("branchExists", not(s.branchExists))
    s' = yieldIfRequested(t, i),
  }
  action withLease(i: int): bool = all {
    awake(s, i),
    s' = yieldIfRequested(recordIo(s, i, false), i),
  }

  action workerStep(i: int): bool = any {
    request(i), retry(i), drop(i), deliver(i), openAndReadHeader(i),
    lockPrimary(i), lockOther(i), unlock(i, true), unlock(i, false), closePager(i),
    pagerIO(i), commit(i), changeBranch(i), withLease(i),
  }

  action step = any {
    grant, acquire, cleanup,
    all { live(s).size() == 0, s' = s },
    {
      nondet i = live(s).oneOf()
      // Leave more room for contention before all workers exit in simulation.
      nondet roll = 0.to(15).oneOf()
      any { workerStep(i), all { roll == 0, exit(i) } }
    },
  }

  val exclusiveHandles = and {
    not(s.ready) or (live(s).contains(s.web) and s.handles == s.web),
    not(live(s).contains(s.handles)) or s.handles == s.web,
    ids.forall(i => not(locked(s.workers.get(i))) or awake(s, i)),
  }
  val protectedIO = s.lastIoSafe
  val refreshedPager = ids.forall(i => {
    val cache = s.workers.get(i).cache
    not(awake(s, i)) or (cache != "stale" and cache != "tombstone")
  })

  // A pending handoff can always advance. The exhaustive test also checks
  // that each waiter has a finite path to ownership with exits disabled.
  val pendingCanAdvance = s.queue.length() == 0 and (s.web == none or s.ready)
    or canGrant or canCleanUp or canAcquire
    or ids.exists(i => awake(s, i) and (locked(s.workers.get(i)) or s.inbox.contains(i)))
    or ids.exists(i => queued(s, i) and notify(s, i) != s.inbox)
}
