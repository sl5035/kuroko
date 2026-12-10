/**
 * The version of this contract; a client and a core that disagree on it must not talk. It is raised with any change to the
 * contract that a client or a core built before it cannot follow, so that the two refuse each other instead of misreading.
 */
export const PROTOCOL_VERSION = 10
