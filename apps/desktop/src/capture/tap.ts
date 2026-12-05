/** The name the capture worklet registers its processor under, which a node asks for it by. */
export const TAP_PROCESSOR = "kuroko-capture-tap"

/**
 * A block as the worklet hands it on: the frame of the audio clock its first sample was heard at, then the samples.
 * Numbers of 64 bits hold that frame exactly for as long as a capture can run; numbers of 32 bits stop after minutes.
 */
export type TapBlock = Float64Array

/** Where the samples of a block begin. */
export const TAP_SAMPLES_FROM = 1
