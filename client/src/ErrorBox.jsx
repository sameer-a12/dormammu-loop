export function ErrorBox({ error }) {
  if (!error) return null;
  const lines = [error.message, ...(error.details ?? [])];
  return (
    <div className="error-box">
      {lines.map((line, index) => (
        <div key={index}>{line}</div>
      ))}
    </div>
  );
}
