import type { AcousticAnalysis } from './analysis';

export interface FormantDisplay {
    count: number;
    minimumIntensity: number;
    minHz: number;
    maxHz: number;
}

// A cached LPC result may be outside the current plot, or held from a
// previous frame at lower live precision. Only report actual plotted dots.
export function visibleFormant(
    point: Pick<AcousticAnalysis, 'formantsHz' | 'drawFormants' | 'formantIntensity'>,
    index: number,
    display: FormantDisplay
) {
    const hz = point.formantsHz[index];
    return point.drawFormants &&
        index < display.count &&
        point.formantIntensity > 0 &&
        point.formantIntensity >= display.minimumIntensity &&
        hz != null &&
        hz >= display.minHz &&
        hz <= display.maxHz
        ? hz
        : null;
}
