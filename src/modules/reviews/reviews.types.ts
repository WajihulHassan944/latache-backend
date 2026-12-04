export interface ReviewPersonView {
  id: string;
  name: string;
  avatar: string;
  role: string;
}

export interface ReviewView {
  id: string;
  bookingId: string;
  /** Service of the reviewed booking, e.g. "Electrician". */
  serviceName: string | null;
  rating: number;
  comment: string;
  author: ReviewPersonView;
  recipient: ReviewPersonView;
  canEdit: boolean;
  canDelete: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewListView {
  view: 'received' | 'given';
  averageRating: number;
  /** Review count per star value across every page (rating filter applied). */
  ratingBreakdown: Record<'1' | '2' | '3' | '4' | '5', number>;
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  items: ReviewView[];
}
