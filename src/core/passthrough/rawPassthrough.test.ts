import {
  extractUniqueServerNames,
  parseRawQueryParam,
  resolveRawPassthroughTarget,
} from '@src/core/passthrough/rawPassthrough.js';
import { ClientStatus, type OutboundConnection, type OutboundConnections } from '@src/core/types/index.js';
import { ErrorCode } from '@src/sdk/contracts/index.js';
import { MCPError } from '@src/utils/core/errorTypes.js';

import { describe, expect, it } from 'vitest';

describe('rawPassthrough', () => {
  describe('parseRawQueryParam', () => {
    it.each([
      ['1', true],
      ['true', true],
      ['TRUE', true],
      [' True ', true],
      ['0', false],
      ['false', false],
      ['FALSE', false],
      [' false ', false],
      [undefined, false],
    ])('parses %j as %s', (input, expected) => {
      expect(parseRawQueryParam(input)).toBe(expected);
    });

    it.each(['yes', '2', 'maybe', '', ['1', '1'], 1, true])('rejects invalid value %j with InvalidParams', (input) => {
      let caught: unknown;
      try {
        parseRawQueryParam(input);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MCPError);
      expect((caught as MCPError).code).toBe(ErrorCode.InvalidParams);
    });
  });

  describe('extractUniqueServerNames', () => {
    it('extracts sorted unique server names across static and template keys', () => {
      const connections: OutboundConnections = new Map([
        ['beta:hash1', { name: 'beta', status: ClientStatus.Connected } as OutboundConnection],
        ['alpha', { name: 'alpha', status: ClientStatus.Connected } as OutboundConnection],
        ['beta:hash2', { name: 'beta', status: ClientStatus.Connected } as OutboundConnection],
        ['gamma:hash3', { name: '', status: ClientStatus.Connected } as OutboundConnection],
      ]);
      expect(extractUniqueServerNames(connections)).toEqual(['alpha', 'beta', 'gamma']);
    });
  });

  describe('resolveRawPassthroughTarget', () => {
    it('returns disabled context when rawEnabled is false regardless of server count', () => {
      expect(resolveRawPassthroughTarget(false, [])).toEqual({ enabled: false });
      expect(resolveRawPassthroughTarget(false, ['alpha'])).toEqual({ enabled: false });
      expect(resolveRawPassthroughTarget(false, ['alpha', 'beta', 'gamma'])).toEqual({ enabled: false });
    });

    it('activates passthrough bound to targetServer when exactly 1 server matches', () => {
      expect(resolveRawPassthroughTarget(true, ['figma'])).toEqual({
        enabled: true,
        targetServer: 'figma',
      });
      // Duplicate connection keys for the same logical server still resolve cleanly.
      expect(resolveRawPassthroughTarget(true, ['figma', 'figma'])).toEqual({
        enabled: true,
        targetServer: 'figma',
      });
    });

    it('fails closed when 0 servers match', () => {
      let caught: unknown;
      try {
        resolveRawPassthroughTarget(true, []);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MCPError);
      expect((caught as MCPError).code).toBe(ErrorCode.InvalidParams);
      expect((caught as MCPError).message).toBe('raw=1 requires exactly 1 matching upstream server; matched 0');
    });

    it('fails closed listing sorted server names when 2+ servers match', () => {
      let caught: unknown;
      try {
        resolveRawPassthroughTarget(true, ['beta', 'alpha']);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MCPError);
      expect((caught as MCPError).code).toBe(ErrorCode.InvalidParams);
      expect((caught as MCPError).message).toBe(
        'raw=1 requires exactly 1 matching upstream server; matched 2 (alpha, beta)',
      );
    });

    it('fails closed when combined with lazy meta-tools mode', () => {
      let caught: unknown;
      try {
        resolveRawPassthroughTarget(true, ['alpha'], { lazyEnabled: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MCPError);
      expect((caught as MCPError).code).toBe(ErrorCode.InvalidParams);
      expect((caught as MCPError).message).toBe('raw=1 cannot be combined with lazy meta-tools');
    });

    it('fails closed when mid-session reload swaps the sole matching server', () => {
      let caught: unknown;
      try {
        resolveRawPassthroughTarget(true, ['beta'], { expectedTargetServer: 'alpha' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MCPError);
      expect((caught as MCPError).code).toBe(ErrorCode.InvalidParams);
      expect((caught as MCPError).message).toContain("target 'alpha'");
    });
  });
});
