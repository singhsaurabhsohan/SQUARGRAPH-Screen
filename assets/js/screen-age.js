export const ageRatings = ['U', 'UA 7+', 'UA 13+', 'UA 16+', 'A'];

export function validAgeRating(value) {
  return ageRatings.includes(value);
}

export function permitsTitle(limit, rating) {
  return !limit || (validAgeRating(rating) && ageRatings.indexOf(rating) <= ageRatings.indexOf(limit));
}
