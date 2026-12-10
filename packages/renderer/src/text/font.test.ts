import { fontVariant } from '@apeiro/core';
import { describe, expect, test } from 'vitest';
import { faceVariants } from './font';

const face = (family: string, weight: string, style = 'normal') =>
  ({ family, weight, style }) as FontFace;

describe('faceVariants', () => {
  test('a face draws its family and style at the weights it covers', () => {
    expect(faceVariants(face('"Geist"', '400'))).toEqual([fontVariant(false, false, 0)]);
    expect(faceVariants(face('Inter', 'bold'))).toEqual([fontVariant(true, false, 1)]);
    // A variable font: one face for regular and bold.
    expect(faceVariants(face('Inter', '100 900', 'italic'))).toEqual([
      fontVariant(false, true, 1),
      fontVariant(true, true, 1),
    ]);
    expect(faceVariants(face('Arial', '400'))).toEqual([]);
  });
});
