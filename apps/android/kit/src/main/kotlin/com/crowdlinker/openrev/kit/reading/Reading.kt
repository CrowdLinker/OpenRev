package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * One request of a screen: shows what was saved at once, then what the server says now.
 *
 * It's used from one thread, the main one.
 */
class Reading<T>(private val clock: () -> Instant = Instant::now) {
    data class State<T>(
        val loaded: Loaded<T>? = null,
        val problem: LoadProblem? = null,
        val isLoading: Boolean = false,
        /** The server is taking its time. */
        val isSlow: Boolean = false,
        /** What's shown belongs to the period or filters chosen before. */
        val isOutdated: Boolean = false,
        /** What's shown was saved earlier, and the server hasn't confirmed it. */
        val isSaved: Boolean = false,
    ) {
        val value: T? get() = loaded?.value
        val currency: String? get() = loaded?.report?.currency
        val isFirstLoad: Boolean get() = loaded == null && problem == null
    }

    private val mutable = MutableStateFlow(State<T>())
    val state: StateFlow<State<T>> get() = mutable

    private var endpoint: Endpoint<T>? = null
    private var owner: String? = null
    private var turn = 0

    suspend fun read(endpoint: Endpoint<T>, client: Client, zone: ZoneId): Unit = coroutineScope {
        turn += 1
        val turn = turn
        fun isCurrent() = this@Reading.turn == turn

        // Never show one key's figures to another.
        if (owner != client.cacheId) {
            owner = client.cacheId
            this@Reading.endpoint = null
            mutable.update { it.copy(loaded = null) }
        }
        // A screen left open overnight: yesterday's total must not wait for the server under "today".
        val shown = this@Reading.endpoint
        mutable.value.loaded?.let { loaded -> if (shown != null && !shown.isCurrent(loaded.date, clock(), zone)) mutable.update { it.copy(loaded = null) } }
        if (shown != endpoint) {
            this@Reading.endpoint = endpoint
            mutable.update { it.copy(isOutdated = it.loaded != null, problem = null) }
            val saved = client.saved(endpoint)
            if (!isCurrent()) return@coroutineScope
            if (saved != null && endpoint.isCurrent(saved.date, clock(), zone)) mutable.update { it.copy(loaded = saved, isOutdated = false, isSaved = true) }
        }
        mutable.update { it.copy(isLoading = true) }
        val hint = launch {
            delay(5000)
            if (isCurrent()) mutable.update { it.copy(isSlow = true) }
        }
        try {
            val answer = client.load(endpoint)
            if (isCurrent()) mutable.update { it.copy(loaded = answer, isOutdated = false, isSaved = false, problem = null) }
        } catch (found: LoadProblem) {
            if (isCurrent()) mutable.update { state ->
                // Figures of another period or day, or that this person may no longer see, must not stay under the new title.
                val isGone = state.isOutdated || !found.isTemporary || state.loaded?.let { !endpoint.isCurrent(it.date, clock(), zone) } == true
                state.copy(problem = found, loaded = if (isGone) null else state.loaded, isOutdated = false)
            }
        } finally {
            hint.cancel()
            if (isCurrent()) mutable.update { it.copy(isLoading = false, isSlow = false) }
        }
    }
}

/** A long list, read page by page. Used from the main thread, too. */
class PagedList<T : Any>(private val clock: () -> Instant = Instant::now, private val id: (T) -> String) {
    data class State<T>(
        val items: List<T> = emptyList(),
        val problem: LoadProblem? = null,
        val isLoading: Boolean = false,
        val hasMore: Boolean = false,
        val hasLoaded: Boolean = false,
        /** What's shown belongs to the period, filters or search chosen before. */
        val isOutdated: Boolean = false,
        /** The amounts' currency. */
        val currency: String? = null,
        /** What the list covers. */
        val range: RangeInfo? = null,
    )

    private val mutable = MutableStateFlow(State<T>())
    val state: StateFlow<State<T>> get() = mutable

    private var turn = 0
    private var owner: String? = null
    private var first: Endpoint<Rows<T>>? = null

    /** When the server gave the first page, or gave it when it was saved. */
    private var date: Instant? = null

    /** The server's own answer to the first page, not a saved one. */
    private var isConfirmed = false
    private var refresh = 0

    /**
     * Reads the first page. Coming back to a list within ten minutes leaves it as it was, however far someone had read; another
     * `refresh` reads it anew.
     */
    suspend fun start(client: Client, zone: ZoneId, refresh: Int = 0, page: (Int) -> Endpoint<Rows<T>>) {
        val endpoint = page(0)
        val isSame = owner == client.cacheId && first == endpoint
        // Yesterday's people aren't today's.
        val known = date
        val isCurrent = known == null || endpoint.isCurrent(known, clock(), zone)
        if (isSame && isCurrent && isConfirmed && mutable.value.problem == null && this.refresh == refresh && known != null &&
            Duration.between(known, clock()) < Duration.ofMinutes(10)
        ) return
        this.refresh = refresh
        turn += 1
        val turn = turn
        isConfirmed = false
        mutable.update { it.copy(problem = null) }
        if (owner != client.cacheId || (isSame && !isCurrent)) {
            owner = client.cacheId
            first = null
            mutable.update { it.copy(items = emptyList(), hasLoaded = false, hasMore = false) }
        }
        if (first != endpoint) {
            first = endpoint
            // That there was nothing before says nothing about what's asked for now.
            mutable.update { it.copy(isOutdated = it.items.isNotEmpty(), hasMore = false, hasLoaded = it.hasLoaded && it.items.isNotEmpty()) }
        }
        if (mutable.value.items.isEmpty() || mutable.value.isOutdated) {
            val saved = client.saved(endpoint)
            if (this.turn != turn) return
            if (saved != null && endpoint.isCurrent(saved.date, clock(), zone)) {
                date = saved.date
                mutable.update { it.copy(items = saved.value.items, currency = saved.report.currency, range = saved.report.range, hasLoaded = true, isOutdated = false) }
            }
        }
        load(client, endpoint, turn, replacing = true)
    }

    suspend fun more(client: Client, page: (Int) -> Endpoint<Rows<T>>) {
        val state = mutable.value
        if (state.hasMore && !state.isLoading) load(client, page(state.items.size), turn, replacing = false)
    }

    private suspend fun load(client: Client, endpoint: Endpoint<Rows<T>>, turn: Int, replacing: Boolean) {
        mutable.update { it.copy(isLoading = true) }
        try {
            val answer = client.load(endpoint)
            if (this.turn != turn) return
            val page = answer.value.items
            if (replacing) {
                date = answer.date
                isConfirmed = true
            }
            mutable.update { state ->
                // New rows on the server push others onto the next page.
                val known = state.items.mapTo(HashSet(), id)
                state.copy(
                    items = if (replacing) page else state.items + page.filter { id(it) !in known }, currency = if (replacing) answer.report.currency else state.currency,
                    range = if (replacing) answer.report.range else state.range, hasMore = page.size == PAGE_SIZE, hasLoaded = true, isOutdated = false, problem = null,
                )
            }
        } catch (found: LoadProblem) {
            if (this.turn != turn) return
            mutable.update { state ->
                val isGone = state.isOutdated || !found.isTemporary
                state.copy(problem = found, items = if (isGone) emptyList() else state.items, hasMore = if (isGone) false else state.hasMore, isOutdated = false)
            }
        } finally {
            if (this.turn == turn) mutable.update { it.copy(isLoading = false) }
        }
    }

    companion object {
        const val PAGE_SIZE = 50
    }
}
