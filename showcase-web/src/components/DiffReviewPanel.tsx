import { diffLines } from 'diff';
import JSZip from 'jszip';
import type { WorkspaceFile } from '../engine/cstSlicer';
import type { ParsedFileEntry } from '../engine/scaffoldParser';

interface DiffReviewPanelProps {
  workspaceFiles: WorkspaceFile[];
  proposedFiles: ParsedFileEntry[];
  rawResponse: string;
  onAcceptFile: (file: ParsedFileEntry) => void;
  onDeclineFile: (path: string) => void;
  onAcceptAll: () => void;
}

export function DiffReviewPanel({
  workspaceFiles,
  proposedFiles,
  rawResponse,
  onAcceptFile,
  onDeclineFile,
  onAcceptAll,
}: DiffReviewPanelProps) {
  const existingMap = new Map(workspaceFiles.map((f) => [f.path, f.content]));

  const handleDownloadZip = async () => {
    const zip = new JSZip();
    const filesToZip = workspaceFiles.length > 0 ? workspaceFiles : proposedFiles;
    for (const f of filesToZip) {
      zip.file(f.path, f.content);
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'prismide-workspace.zip';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div className="btn-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="muted" style={{ fontSize: '0.78rem' }}>
          {proposedFiles.length > 0
            ? `${proposedFiles.length} proposed file change(s) ready for Accept / Decline review`
            : 'No pending multi-file diffs. Run a prompt or switch to Edit / Fix / Scaffold.'}
        </span>
        <div className="btn-row">
          {proposedFiles.length > 0 && (
            <button type="button" className="btn btn-accept" onClick={onAcceptAll}>
              Accept All ({proposedFiles.length})
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={handleDownloadZip}
            disabled={workspaceFiles.length === 0 && proposedFiles.length === 0}
          >
            Download .zip
          </button>
        </div>
      </div>

      {proposedFiles.map((file) => {
        const before = existingMap.get(file.path) ?? '';
        const hunks = diffLines(before, file.content);
        const isNew = !existingMap.has(file.path);

        return (
          <div key={file.path} className="diff-card">
            <div className="diff-card-head">
              <div>
                <span className="mono" style={{ fontWeight: 700 }}>
                  {file.path}
                </span>{' '}
                <span className="preset-badge">{isNew ? 'NEW FILE' : 'MODIFIED'}</span>
              </div>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-accept"
                  onClick={() => onAcceptFile(file)}
                >
                  Accept
                </button>
                <button
                  type="button"
                  className="btn btn-decline"
                  onClick={() => onDeclineFile(file.path)}
                >
                  Decline
                </button>
              </div>
            </div>

            <div className="diff-body">
              {hunks.map((part, idx) => {
                const lines = part.value.replace(/\n$/, '').split('\n');
                const cls = part.added
                  ? 'diff-row-add'
                  : part.removed
                  ? 'diff-row-del'
                  : 'diff-row-ctx';
                const prefix = part.added ? '+ ' : part.removed ? '- ' : '  ';
                const displayLines =
                  !part.added && !part.removed && lines.length > 6
                    ? [...lines.slice(0, 2), `... (${lines.length - 4} unchanged lines) ...`, ...lines.slice(-2)]
                    : lines;

                return (
                  <div key={idx} className={cls}>
                    {displayLines.map((l, lIdx) => (
                      <div key={lIdx}>{`${prefix}${l}`}</div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {proposedFiles.length === 0 && rawResponse && (
        <pre className="sliced-pre">{rawResponse}</pre>
      )}
    </div>
  );
}
