describe("home page", () => {
  it("greets lando", () => {
    cy.visit("/");
    cy.title().should("eq", "Cypress demo");
    cy.get("h1").should("have.text", "hello lando");
  });
});
