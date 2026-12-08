import type {
  CallingNode,
  DerivedNode,
  Retain,
  SourceNode,
} from "@isograph/pico";
import {
  createDerivedNode,
  createSourceNode,
  disposeIfUnneeded,
  readDerived,
  readDerivedOutsideComputation,
  readSource,
  releaseRetain,
  retainDerivedNode,
  writeSource,
} from "@isograph/pico";
import { StrongCache, WeakCache } from "@wry/caches";
import { Trie } from "@wry/trie";

/**
 * Memoized functions and dependency keys backed by the Pico dependency graph.
 *
 * Every cached entry of a function returned by `wrap` is a Pico derived node.
 * Every key of a dependency returned by `dep` is a Pico source node. Code
 * running inside a cached entry does not receive Pico's `CallingNode`
 * argument, so the computation stores it in `currentCallingNode` while it
 * runs, and nested `wrap` calls and `dep` reads pass it to Pico.
 */

let currentCallingNode: CallingNode | undefined;
/** The entry whose computation is running. */
let currentEntry: Entry<any, any> | undefined;

/**
 * True while a computation runs with the arguments of its previous
 * computation, which Pico started while verifying a dependent.
 */
let computingWithPreviousArguments = false;

/**
 * Retains, releases and source writes requested while a computation runs.
 * Pico forbids them inside computations, so they run after the outermost read
 * returns. Retains run first, while every node computed by that read is still
 * clean, and writes run last.
 */
let deferredRetains: Array<Entry<any, any>> = [];
let deferredReleases: Array<Entry<any, any>> = [];
let deferredWrites: Array<SourceNode<number>> = [];
const cachesToClean = new Set<{ clean(): void }>();

function retainEntry(entry: Entry<any, any>) {
  if (!entry.disposed && entry.retain === undefined) {
    entry.retain = retainDerivedNode(entry.node);
  }
}

/**
 * Releases a removed entry's retain and, when nothing else reads its node,
 * disposes the node at once, dropping its value and its edges.
 */
function releaseEntry(entry: Entry<any, any>) {
  leaveReaderSets(entry);
  const retain = entry.retain;
  if (retain) {
    entry.retain = undefined;
    releaseRetain(retain);
  }
  disposeIfUnneeded(entry.node);
}

function leaveReaderSets(entry: Entry<any, any>) {
  if (entry.readerSets.length) {
    entry.readerSets.forEach((readers) => readers.delete(entry));
    entry.readerSets.length = 0;
  }
}

function invalidate(source: SourceNode<number>) {
  if (currentCallingNode !== undefined) {
    deferredWrites.push(source);
  } else {
    writeSource(source, source.value + 1);
  }
}

function finishOutermostRead() {
  if (
    !deferredRetains.length &&
    !deferredReleases.length &&
    !deferredWrites.length &&
    !cachesToClean.size
  ) {
    return;
  }
  while (
    deferredRetains.length ||
    deferredReleases.length ||
    deferredWrites.length
  ) {
    const retains = deferredRetains;
    const releases = deferredReleases;
    const writes = deferredWrites;
    deferredRetains = [];
    deferredReleases = [];
    deferredWrites = [];
    retains.forEach(retainEntry);
    releases.forEach(releaseEntry);
    writes.forEach((source) => writeSource(source, source.value + 1));
  }
  if (cachesToClean.size) {
    cachesToClean.forEach((cache) => cache.clean());
    cachesToClean.clear();
  }
}

/** The value stored in a node whose function threw. Every read rethrows it. */
class Thrown {
  constructor(public readonly error: unknown) {}
}

/**
 * The value of a node that Pico recomputed while verifying a dependent,
 * outside a call of the wrapped function, when the entry cannot reuse the
 * arguments of its previous computation. The next call replaces the node.
 */
const STALE = {} as const;

/** What supplied the arguments of an entry's most recent computation. */
const enum LastRun {
  /** A call of the wrapped function. */
  Call,
  /** The arguments of the previous computation, during verification. */
  PreviousArguments,
  /** No arguments were available, so the computation returned STALE. */
  Stale,
}

interface Entry<TArgs extends any[], TResult> {
  node: DerivedNode<TResult | Thrown | typeof STALE>;
  retain: Retain<unknown> | undefined;
  /** The arguments of the call that is reading the node. */
  args: TArgs | undefined;
  /** The arguments of the most recent computation, kept only by wraps with `argumentsEquivalent`. */
  previousArgs: TArgs | undefined;
  lastRun: LastRun;
  invalidation: SourceNode<number> | undefined;
  disposed: boolean;
  /** Removes the entry from its cache; called by `dep().dirty` with "forget". */
  forget: (() => void) | undefined;
  /** The reader sets of forgettable dependency keys this entry joined. */
  readerSets: Array<Set<Entry<any, any>>>;
}

type WrapOptions<
  TArgs extends any[],
  TKeyArgs extends any[] = TArgs,
  TCacheKey = any,
> = {
  max?: number;
  keyArgs?: (...args: TArgs) => TKeyArgs;
  makeCacheKey: (...args: TKeyArgs) => TCacheKey | undefined;
  cache?: new (
    max: number,
    dispose: (entry: Entry<TArgs, any>) => void
  ) => CommonCache<TCacheKey, Entry<TArgs, any>>;
  /**
   * When true, every entry reads a source node that `dirty` writes, so
   * `dirty` invalidates the entry and the entries that read it.
   */
  dirtyable?: boolean;
  /**
   * Returns true when computing with `previous` gives the same result as
   * computing with `next`, for two argument lists with the same cache key.
   * With it, Pico can recompute an entry with its previous arguments while
   * verifying a dependent, and a later call with equivalent arguments keeps
   * that result. Without it, such a recompute replaces the entry's node.
   */
  argumentsEquivalent?: (previous: TArgs, next: TArgs) => boolean;
};

interface CommonCache<K, V> {
  has(key: K): boolean;
  get(key: K): V | undefined;
  set(key: K, value: V): V;
  delete(key: K): boolean;
  clean(): void;
  readonly size: number;
}

export interface WrappedFunction<
  TArgs extends any[],
  TResult,
  TKeyArgs extends any[] = TArgs,
  TCacheKey = any,
> {
  (...args: TArgs): TResult;
  readonly size: number;
  readonly options: {
    max: number;
    keyArgs?: (...args: TArgs) => TKeyArgs;
    makeCacheKey: (...args: TKeyArgs) => TCacheKey | undefined;
  };
  dirty: (...args: TKeyArgs) => void;
  dirtyKey: (key: TCacheKey | undefined) => void;
  peek: (...args: TKeyArgs) => TResult | undefined;
  forget: (...args: TKeyArgs) => boolean;
  forgetKey: (key: TCacheKey | undefined) => boolean;
  makeCacheKey: (...args: TKeyArgs) => TCacheKey | undefined;
}

export function wrap<
  TArgs extends any[],
  TResult,
  TKeyArgs extends any[] = TArgs,
  TCacheKey = any,
>(
  originalFunction: (...args: TArgs) => TResult,
  {
    max = Math.pow(2, 16),
    keyArgs,
    makeCacheKey,
    cache: cacheOption = StrongCache as any,
    dirtyable = false,
    argumentsEquivalent,
  }: WrapOptions<TArgs, TKeyArgs, TCacheKey>
): WrappedFunction<TArgs, TResult, TKeyArgs, TCacheKey> {
  const cache: CommonCache<TCacheKey, Entry<TArgs, TResult>> = new cacheOption(
    max,
    disposeEntry
  );

  function disposeEntry(entry: Entry<TArgs, TResult>) {
    if (entry.disposed) return;
    entry.disposed = true;
    if (currentCallingNode === undefined) {
      releaseEntry(entry);
    } else {
      deferredReleases.push(entry);
    }
  }

  function createEntry(key: TCacheKey): Entry<TArgs, TResult> {
    const entry: Entry<TArgs, TResult> = {
      node: createDerivedNode((callingNode) => {
        const enclosingRunUsesPreviousArguments =
          computingWithPreviousArguments;
        let args = entry.args;
        if (args !== undefined) {
          entry.args = undefined;
          // A call made by a computation that reused its previous arguments
          // passes arguments derived from those, so its result is checked
          // like one computed from previous arguments.
          entry.lastRun =
            enclosingRunUsesPreviousArguments && argumentsEquivalent ?
              LastRun.PreviousArguments
            : LastRun.Call;
        } else if (entry.previousArgs !== undefined) {
          args = entry.previousArgs;
          entry.lastRun = LastRun.PreviousArguments;
        } else {
          entry.lastRun = LastRun.Stale;
          return STALE;
        }
        if (argumentsEquivalent) entry.previousArgs = args;
        leaveReaderSets(entry);
        if (dirtyable) {
          readSource(
            callingNode,
            entry.invalidation || (entry.invalidation = createSourceNode(0))
          );
        }
        const parent = currentCallingNode;
        const parentEntry = currentEntry;
        currentCallingNode = callingNode;
        currentEntry = entry;
        computingWithPreviousArguments =
          entry.lastRun === LastRun.PreviousArguments;
        try {
          return originalFunction.apply(null, args);
        } catch (error) {
          return new Thrown(error);
        } finally {
          currentCallingNode = parent;
          currentEntry = parentEntry;
          computingWithPreviousArguments = enclosingRunUsesPreviousArguments;
        }
      }),
      retain: undefined,
      args: undefined,
      previousArgs: undefined,
      // A WeakCache entry has no forget function, because the function would
      // hold its key strongly.
      forget:
        cacheOption === WeakCache ? undefined : (
          () => {
            if (!entry.disposed) cache.delete(key);
          }
        ),
      readerSets: [],
      lastRun: LastRun.Call,
      invalidation: undefined,
      disposed: false,
    };
    return entry;
  }

  function read(entry: Entry<TArgs, TResult>, args: TArgs | undefined) {
    entry.args = args;
    const callingNode = currentCallingNode;
    let value: TResult | Thrown | typeof STALE;
    if (callingNode) {
      value = readDerived(callingNode, entry.node);
      entry.args = undefined;
      if (entry.retain === undefined) deferredRetains.push(entry);
    } else {
      try {
        // Retaining a new entry before the read computes it and keeps Pico
        // from queueing the unretained node for cleanup.
        retainEntry(entry);
        value = readDerivedOutsideComputation(entry.node);
      } finally {
        entry.args = undefined;
        finishOutermostRead();
      }
    }
    return value;
  }

  // Returns the entry for a call with `args`, replacing an entry whose last
  // computation used arguments that this call would not have used.
  function entryForCall(key: TCacheKey, args: TArgs) {
    let entry = cache.get(key);
    if (
      entry &&
      (entry.lastRun === LastRun.Stale ||
        (entry.lastRun === LastRun.PreviousArguments &&
          !argumentsEquivalent!(entry.previousArgs!, args)))
    ) {
      disposeEntry(entry);
      entry = undefined;
    }
    if (!entry) {
      cache.set(key, (entry = createEntry(key)));
    }
    return entry;
  }

  function callWithKey(key: TCacheKey | undefined, args: TArgs) {
    if (key === void 0) {
      return originalFunction.apply(null, args);
    }
    const entry = entryForCall(key, args);
    let value: TResult | Thrown | typeof STALE;
    if (currentCallingNode === undefined) {
      value = read(entry, args);
      cache.clean();
    } else {
      // Excess entries are removed only after the outermost read, so a
      // computation never loses an entry it is about to read.
      cachesToClean.add(cache);
      value = read(entry, args);
    }
    if (value instanceof Thrown) throw value.error;
    return value as TResult;
  }

  const wrapped = function (this: unknown) {
    const args = Array.prototype.slice.call(arguments) as TArgs;
    return callWithKey(
      makeCacheKey.apply(
        null,
        keyArgs ? keyArgs.apply(null, args) : (args as any)
      ),
      args
    );
  } as WrappedFunction<TArgs, TResult, TKeyArgs, TCacheKey>;

  Object.defineProperty(wrapped, "size", {
    get: () => cache.size,
    configurable: false,
    enumerable: false,
  });

  Object.freeze(
    ((wrapped as any).options = {
      max,
      keyArgs,
      makeCacheKey,
    })
  );

  function dirtyKey(key: TCacheKey | undefined) {
    const entry = key && cache.get(key);
    if (entry && entry.invalidation) {
      invalidate(entry.invalidation);
    }
  }
  wrapped.dirtyKey = dirtyKey;
  wrapped.dirty = function dirty() {
    dirtyKey(makeCacheKey.apply(null, arguments as any));
  };

  // Returns the current value of an existing entry, or undefined when there
  // is no entry or it threw. An entry whose input changed recomputes with its
  // previous arguments when it has them, and otherwise yields undefined.
  wrapped.peek = function peek() {
    const keyArgsList = Array.prototype.slice.call(arguments) as TKeyArgs;
    const key = makeCacheKey.apply(null, keyArgsList);
    const entry = key && cache.get(key);
    if (!entry || entry.lastRun === LastRun.Stale) {
      return undefined;
    }
    const value = read(entry, keyArgs ? undefined : (keyArgsList as any));
    if (value === STALE || value instanceof Thrown) return undefined;
    return value as TResult;
  };

  function forgetKey(key: TCacheKey | undefined) {
    return key ? cache.delete(key) : false;
  }
  wrapped.forgetKey = forgetKey;
  wrapped.forget = function forget() {
    return forgetKey(makeCacheKey.apply(null, arguments as any));
  };
  wrapped.makeCacheKey = makeCacheKey;

  return Object.freeze(wrapped);
}

export type DependencyFunction<TKey> = {
  (key: TKey): void;
  dirty: (key: TKey, entryMethodName?: "setDirty" | "forget") => void;
};

type DepOptions<TKey> = {
  /**
   * Keys that `dirty(key, "forget")` can be called with. For these keys the
   * dependency records which entries read them, so a forget can remove those
   * entries from their caches.
   */
  forgettable?: (key: TKey) => boolean;
};

/**
 * A set of dependency keys. Calling the function inside a wrapped function
 * records a read of the key's source node. `dirty(key)` writes that source,
 * which invalidates every entry that read the key.
 */
export function dep<TKey>({
  forgettable,
}: DepOptions<TKey> = {}): DependencyFunction<TKey> {
  const sourcesByKey = new Map<TKey, SourceNode<number>>();
  const readersByKey = new Map<TKey, Set<Entry<any, any>>>();

  function depend(key: TKey) {
    const callingNode = currentCallingNode;
    if (callingNode) {
      let source = sourcesByKey.get(key);
      if (!source) {
        sourcesByKey.set(key, (source = createSourceNode(0)));
      }
      readSource(callingNode, source);
      const entry = currentEntry;
      if (entry && entry.forget && forgettable && forgettable(key)) {
        let readers = readersByKey.get(key);
        if (!readers) readersByKey.set(key, (readers = new Set()));
        if (!readers.has(entry)) {
          readers.add(entry);
          entry.readerSets.push(readers);
        }
      }
    }
  }

  depend.dirty = function dirty(
    key: TKey,
    entryMethodName?: "setDirty" | "forget"
  ) {
    const source = sourcesByKey.get(key);
    if (source) {
      // The entries that read this source recompute and read a new source
      // for the key, so this one is never read again.
      sourcesByKey.delete(key);
      invalidate(source);
    }
    const readers = readersByKey.get(key);
    if (readers) {
      readersByKey.delete(key);
      if (entryMethodName === "forget") {
        // Also remove the entries that read the key from their caches, which
        // releases them.
        [...readers].forEach((entry) => entry.forget!());
      }
    }
  };

  return depend;
}

let defaultKeyTrie: Trie<object> | undefined;
export function defaultMakeCacheKey(...args: any[]): object {
  const trie = defaultKeyTrie || (defaultKeyTrie = new Trie(true));
  return trie.lookupArray(args);
}
