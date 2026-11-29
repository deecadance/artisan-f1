// Single entry point for the UI library: Preact + hooks + htm in one ~13 KB module (no build step).
// Exports: h, html, render, Component, createContext, useState, useReducer, useEffect, useLayoutEffect,
// useRef, useImperativeHandle, useMemo, useCallback, useContext, useDebugValue, useErrorBoundary.
// htm templates may have several root nodes (they return an array), so no Fragment is needed.
export * from 'https://cdn.jsdelivr.net/npm/htm@3.1.1/preact/standalone.module.js';
