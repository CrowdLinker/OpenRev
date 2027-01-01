package com.crowdlinker.openrev.kit

/** Why a server couldn't be added. */
sealed class ConnectionProblem : Exception() {
    data object EmptyAddress : ConnectionProblem()
    data object BadAddress : ConnectionProblem()

    /** Something answered, but it isn't OpenRev. */
    data class NotOpenRev(val host: String) : ConnectionProblem()

    /** A sign-in page of something in front of OpenRev answered. */
    data class BehindSignIn(val host: String) : ConnectionProblem()

    /** It was meant to be plain http, and there's no answer over https. */
    data class NeedsHttps(val host: String) : ConnectionProblem()
    data class TooOld(val version: String, val needed: String) : ConnectionProblem()
    data class Unreachable(val host: String) : ConnectionProblem()
    data object Offline : ConnectionProblem()
    data class BadCertificate(val host: String) : ConnectionProblem()
    data object NotAToken : ConnectionProblem()
    data object TokenRefused : ConnectionProblem()
    data class PairingFailed(val text: String) : ConnectionProblem()

    /** An OpenRev from before codes existed. */
    data object PairingUnknown : ConnectionProblem()

    /** The key works, but there's nothing to show yet. */
    data object NoWebsites : ConnectionProblem()
}

/** Why a report couldn't be loaded. */
sealed class LoadProblem : Exception() {
    data object Offline : LoadProblem()

    /** No answer, or none in time. */
    data object Unreachable : LoadProblem()
    data object TimedOut : LoadProblem()

    /** The token was deleted, or its owner's account. */
    data object SignedOut : LoadProblem()

    /** The person can no longer see this website, or not its revenue. */
    data class NotAllowed(val text: String) : LoadProblem()
    data class NotFound(val text: String) : LoadProblem()

    /**
     * This server has no such report: it's older than the app. A proxy could say the same, so nothing is deleted for it, and asking
     * again may help.
     */
    data object Missing : LoadProblem()
    data object Busy : LoadProblem()
    data class Server(val text: String) : LoadProblem()

    /** The answer isn't what this version of the app understands. */
    data object Unreadable : LoadProblem()

    /** Whether trying again could help without the person doing something first. */
    val isTemporary: Boolean
        get() = when (this) {
            Offline, Unreachable, TimedOut, Missing, Busy, is Server -> true
            SignedOut, is NotAllowed, is NotFound, Unreadable -> false
        }
}
