import { type GuideSection, screenshotUrl } from "./content";
import { GuideNavigation } from "./GuideNavigation";
import { GuideScreenshot } from "./GuideScreenshot";

import styles from "./guide.module.css";

function ResultsTable({ table }: { table: NonNullable<GuideSection["table"]> }) {
	return (
		<div className={styles.table}>
			<table>
				<caption>{table.heading}</caption>
				<thead>
					<tr>
						{table.columns.map((column) => (
							<th key={column} scope="col">
								{column}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{table.rows.map(([label, value, result]) => (
						<tr key={label}>
							<th scope="row">{label}</th>
							<td>{value}</td>
							<td>{result}</td>
						</tr>
					))}
				</tbody>
			</table>
			<p>{table.note}</p>
		</div>
	);
}

export function ToolGuide({ guide }: { guide: GuideSection[] }) {
	return (
		<>
			<GuideNavigation
				sections={[
					...guide.map(({ id, link }) => ({ id, link })),
					{ id: "questions", link: "FAQ" },
				]}
			/>
			<article className={styles.guide} data-tool-guide="">
				{guide.map(({ id, heading, lead, points, shot, notes, table }, i) => {
					const List = i === 0 ? "ol" : "ul";
					return (
						<section
							key={id}
							id={id}
							aria-labelledby={`${id}-title`}
							data-portrait={shot.height > shot.width}
						>
							<div className={styles.feature}>
								<div className={styles.intro}>
									<h2 id={`${id}-title`}>{heading}</h2>
									<p>{lead}</p>
								</div>
								<figure>
									<GuideScreenshot
										src={screenshotUrl(shot)}
										title={heading}
										alt={shot.alt}
										width={shot.width}
										height={shot.height}
									/>
									<figcaption>{shot.caption}</figcaption>
								</figure>
								<List>
									{points.map(([label, copy]) => (
										<li key={label}>
											<strong>{label}</strong> {copy}
										</li>
									))}
								</List>
							</div>
							<div className={styles.details}>
								<div className={styles.notes}>
									{notes.map(([title, copy]) => (
										<div key={title}>
											<h3>{title}</h3>
											<p>{copy}</p>
										</div>
									))}
								</div>
								{table && <ResultsTable table={table} />}
							</div>
						</section>
					);
				})}
			</article>
		</>
	);
}
